// One-setting saves can't wipe a site (k8s-deployment-controller.js
// update_configmap_field, delete_configmap_field, and the protected-key
// guard in create_or_update_configmap).  No cluster: k8s is a fake.
// Run: node test/configmap-field-guard.test.js
//
// The bug: POST /environs/SITE/env/FIELD with an empty or missing value fell
// through to a full replace, leaving the site with only WEB_NAME (plus FIELD).
// Without mongo and API_SECRET the dashboard refuses to open the site.
//
// Negative control: against 50da678 (RC2) 22 of the 29 controller cases
// fail: the site is wiped, created, or the route doesn't exist.

var assert = require('assert');
var http = require('http');
var hc = require('../lib/tenant-healthcheck');
var td = require('../lib/tenant-defaults');
var configure = require('../k8s-deployment-controller');
var configure_inspector = require('../k8s-inspector');

var cases = [ ];
function test (name, fn) { cases.push({ name: name, fn: fn }); }

var SITE = { WEB_NAME: 'tenant-a', mongo: 'mongodb://FAKE/db', API_SECRET: 'FAKE-SECRET-0123456789', DISPLAY_UNITS: 'mg/dl', ENABLE: 'careportal basal' };

function fake_k8s (existing) {
  var calls = { reads: 0, replaces: [ ], creates: [ ], patches: [ ] };
  var maps = { };
  (existing || [ ]).forEach(function (data) {
    maps[data.WEB_NAME] = { metadata: { name: data.WEB_NAME, resourceVersion: '1', annotations: { }, labels: { } }, data: Object.assign({ }, data) };
  });
  function err (code) {
    var e = new Error('HTTP request failed'); e.statusCode = code;
    e.response = { statusCode: code, request: { headers: { Authorization: 'Bearer FAKE-SA-TOKEN' } } };
    return e;
  }
  function copy (o) { return JSON.parse(JSON.stringify(o)); }
  var k8s = {
    readNamespacedConfigMap: function (name) {
      calls.reads++;
      return maps[name] ? Promise.resolve({ body: copy(maps[name]) }) : Promise.reject(err(404));
    },
    replaceNamespacedConfigMap: function (name, ns, body) {
      calls.replaces.push(copy(body));
      if (!maps[name]) return Promise.reject(err(404));
      if (body.metadata.resourceVersion != maps[name].metadata.resourceVersion) return Promise.reject(err(409));
      maps[name] = copy(body);
      maps[name].metadata.resourceVersion = String(+body.metadata.resourceVersion + 1);
      return Promise.resolve({ body: copy(maps[name]) });
    },
    createNamespacedConfigMap: function (ns, body) {
      calls.creates.push(copy(body));
      maps[body.metadata.name] = copy(body);
      return Promise.resolve({ body: copy(body) });
    },
    patchNamespacedConfigMap: function (name, ns, patch) {
      calls.patches.push(copy(patch));
      if (!maps[name]) return Promise.reject(err(404));
      Object.keys(patch.data || { }).forEach(function (k) {
        if (patch.data[k] === null) delete maps[name].data[k]; else maps[name].data[k] = patch.data[k];
      });
      return Promise.resolve({ body: copy(maps[name]) });
    }
  };
  return { k8s: k8s, calls: calls, maps: maps };
}

function with_server (cluster, fn) {
  var logs = [ ];
  var log = console.log;
  console.log = function ( ) { logs.push(Array.prototype.map.call(arguments, function (a) { return typeof a == 'string' ? a : JSON.stringify(a); }).join(' ')); };
  var server = configure({
    name: 'test', appsApi: { }, consul: { }, k8s: cluster.k8s,
    MULTIENV_K8S_NAMESPACE: 'default', MULTIENV_HEALTH_CHECK_SERVICE: 'http://c:3000/',
    MULTIENV_TENANT_NODEPOOL_TARGET: 'pool',
    requests: { cpu: '5m', memory: '120Mi' }, limits: { cpu: '500m', memory: '500Mi' },
    default: { deployment: { annotations: { }, labels: { } }, configmap: { annotations: { }, labels: { } } },
    healthcheck: hc.config({ }), tenant_defaults: td.config({ })
  });
  function done ( ) { console.log = log; server.close( ); }
  return new Promise(function (resolve) { server.listen(0, '127.0.0.1', resolve); })
    .then(function ( ) { return fn(server, logs); })
    .then(function (v) { done( ); return v; }, function (e) { done( ); throw e; });
}

function request (server, method, path, body, form) {
  return new Promise(function (resolve, reject) {
    var payload = body === undefined ? '' : (form ? body : JSON.stringify(body));
    var type = form ? 'application/x-www-form-urlencoded' : 'application/json';
    var req = http.request({ host: '127.0.0.1', port: server.address( ).port, method: method, path: path,
      headers: { 'content-type': type, 'content-length': Buffer.byteLength(payload) } }, function (res) {
      var chunks = '';
      res.on('data', function (c) { chunks += c; });
      res.on('end', function ( ) { resolve({ status: res.statusCode, body: chunks }); });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function intact (cluster) { assert.deepStrictEqual(cluster.maps['tenant-a'].data, SITE, 'site settings unchanged'); }

// ------------------------------------------------- one setting, refused

[ [ 'empty string', { CUSTOM_TITLE: '' } ],
  [ 'key missing (undefined dropped by jQuery/JSON)', { } ],
  [ 'null', { CUSTOM_TITLE: null } ],
  [ 'an array', { CUSTOM_TITLE: [ 'a' ] } ],
  [ 'an object', { CUSTOM_TITLE: { a: 1 } } ]
].forEach(function (c) {
  [ '/environs', '/configmaps' ].forEach(function (pre) {
    test(pre + ' field POST with ' + c[0] + ' is refused and the site is intact', function ( ) {
      var cluster = fake_k8s([ SITE ]);
      return with_server(cluster, function (server) {
        return request(server, 'POST', pre + '/tenant-a/env/CUSTOM_TITLE', c[1]).then(function (r) {
          assert.strictEqual(r.status, 400);
          assert.strictEqual(cluster.calls.replaces.length, 0, 'no write');
          assert.strictEqual(cluster.calls.creates.length, 0, 'no create');
          intact(cluster);
        });
      });
    });
  });
});

test('form-encoded empty value (the dashboard sends forms) is refused', function ( ) {
  var cluster = fake_k8s([ SITE ]);
  return with_server(cluster, function (server) {
    return request(server, 'POST', '/environs/tenant-a/env/ENABLE', 'ENABLE=', true).then(function (r) {
      assert.strictEqual(r.status, 400);
      intact(cluster);
    });
  });
});

test('the value only in the query string is accepted (suggest merges the query)', function ( ) {
  var cluster = fake_k8s([ SITE ]);
  return with_server(cluster, function (server) {
    return request(server, 'POST', '/environs/tenant-a/env/CUSTOM_TITLE?CUSTOM_TITLE=Mine', { }).then(function (r) {
      assert.strictEqual(r.status, 200);
      assert.strictEqual(cluster.maps['tenant-a'].data.CUSTOM_TITLE, 'Mine');
    });
  });
});

test('WEB_NAME cannot be set through the field route', function ( ) {
  var cluster = fake_k8s([ SITE ]);
  return with_server(cluster, function (server) {
    return request(server, 'POST', '/environs/tenant-a/env/WEB_NAME', { WEB_NAME: 'other' }).then(function (r) {
      assert.strictEqual(r.status, 400);
      intact(cluster);
    });
  });
});

// ------------------------------------------------- one setting, accepted

test('a field POST changes only that key and returns its value', function ( ) {
  var cluster = fake_k8s([ SITE ]);
  return with_server(cluster, function (server) {
    return request(server, 'POST', '/environs/tenant-a/env/CUSTOM_TITLE', { CUSTOM_TITLE: 'My CGM' }).then(function (r) {
      assert.strictEqual(r.status, 200);
      assert.strictEqual(JSON.parse(r.body), 'My CGM');
      assert.deepStrictEqual(cluster.maps['tenant-a'].data, Object.assign({ }, SITE, { CUSTOM_TITLE: 'My CGM' }));
    });
  });
});

test('false, 0 and numbers are stored as strings, not treated as empty', function ( ) {
  var cluster = fake_k8s([ SITE ]);
  return with_server(cluster, function (server) {
    return request(server, 'POST', '/environs/tenant-a/env/AUTH_DEFAULT_ROLES_ON', { AUTH_DEFAULT_ROLES_ON: false })
      .then(function (r) { assert.strictEqual(r.status, 200); return request(server, 'POST', '/environs/tenant-a/env/BG_LOW', { BG_LOW: 0 }); })
      .then(function (r) {
        assert.strictEqual(r.status, 200);
        var d = cluster.maps['tenant-a'].data;
        assert.strictEqual(d.AUTH_DEFAULT_ROLES_ON, 'false');
        assert.strictEqual(d.BG_LOW, '0');
        assert.strictEqual(d.mongo, SITE.mongo);
        assert.strictEqual(d.API_SECRET, SITE.API_SECRET);
      });
  });
});

test('a field POST other keys in the body does not change them', function ( ) {
  var cluster = fake_k8s([ SITE ]);
  return with_server(cluster, function (server) {
    return request(server, 'POST', '/environs/tenant-a/env/CUSTOM_TITLE', { CUSTOM_TITLE: 'x', API_SECRET: 'other', mongo: '' }).then(function (r) {
      assert.strictEqual(r.status, 200);
      assert.strictEqual(cluster.maps['tenant-a'].data.API_SECRET, SITE.API_SECRET);
      assert.strictEqual(cluster.maps['tenant-a'].data.mongo, SITE.mongo);
    });
  });
});

test('a field POST for a site with no ConfigMap is 404 and never creates one', function ( ) {
  var cluster = fake_k8s([ ]);
  return with_server(cluster, function (server) {
    return request(server, 'POST', '/environs/nope/env/CUSTOM_TITLE', { CUSTOM_TITLE: 'x' }).then(function (r) {
      assert.strictEqual(r.status, 404);
      assert.strictEqual(cluster.calls.creates.length, 0);
      assert.ok(r.body.indexOf('FAKE-SA-TOKEN') < 0);
    });
  });
});

test('a write that raced another (stale resourceVersion) is 409, not a lost update', function ( ) {
  var cluster = fake_k8s([ SITE ]);
  var read = cluster.k8s.readNamespacedConfigMap;
  cluster.k8s.readNamespacedConfigMap = function (name) {
    return read(name).then(function (r) { cluster.maps[name].metadata.resourceVersion = '7'; return r; });
  };
  return with_server(cluster, function (server) {
    return request(server, 'POST', '/environs/tenant-a/env/CUSTOM_TITLE', { CUSTOM_TITLE: 'x' }).then(function (r) {
      assert.strictEqual(r.status, 409);
      intact(cluster);
    });
  });
});

// ------------------------------------------------- remove one setting

test('DELETE of one field removes only that key', function ( ) {
  var cluster = fake_k8s([ SITE ]);
  return with_server(cluster, function (server) {
    return request(server, 'DELETE', '/environs/tenant-a/env/ENABLE').then(function (r) {
      assert.strictEqual(r.status, 204);
      var want = Object.assign({ }, SITE); delete want.ENABLE;
      assert.deepStrictEqual(cluster.maps['tenant-a'].data, want);
      assert.deepStrictEqual(cluster.calls.patches, [ { data: { ENABLE: null } } ]);
    });
  });
});

[ 'mongo', 'API_SECRET', 'WEB_NAME' ].forEach(function (k) {
  test('DELETE of ' + k + ' is refused', function ( ) {
    var cluster = fake_k8s([ SITE ]);
    return with_server(cluster, function (server) {
      return request(server, 'DELETE', '/configmaps/tenant-a/env/' + k).then(function (r) {
        assert.strictEqual(r.status, 400);
        assert.strictEqual(cluster.calls.patches.length, 0);
        intact(cluster);
      });
    });
  });
});

test('DELETE of a field of a missing site is 404', function ( ) {
  var cluster = fake_k8s([ ]);
  return with_server(cluster, function (server) {
    return request(server, 'DELETE', '/environs/nope/env/ENABLE').then(function (r) {
      assert.strictEqual(r.status, 404);
    });
  });
});

// ------------------------------------------------- full replace

test('a full replace that drops mongo or API_SECRET is refused', function ( ) {
  var cluster = fake_k8s([ SITE ]);
  return with_server(cluster, function (server) {
    return request(server, 'POST', '/environs/tenant-a', { BRIDGE_USER_NAME: 'u', ENABLE: 'bridge' }).then(function (r) {
      assert.strictEqual(r.status, 400);
      assert.ok(/mongo, API_SECRET/.test(r.body), r.body);
      assert.strictEqual(cluster.calls.replaces.length, 0);
      intact(cluster);
    });
  });
});

test('a full replace that blanks API_SECRET is refused', function ( ) {
  var cluster = fake_k8s([ SITE ]);
  return with_server(cluster, function (server) {
    return request(server, 'POST', '/environs/tenant-a', Object.assign({ }, SITE, { API_SECRET: '' })).then(function (r) {
      assert.strictEqual(r.status, 400);
      intact(cluster);
    });
  });
});

test('a full replace that keeps them still replaces (unchanged behaviour)', function ( ) {
  var cluster = fake_k8s([ SITE ]);
  var next = { mongo: SITE.mongo, API_SECRET: SITE.API_SECRET, ENABLE: 'bridge', BRIDGE_USER_NAME: 'u' };
  return with_server(cluster, function (server) {
    return request(server, 'POST', '/environs/tenant-a', next).then(function (r) {
      assert.strictEqual(r.status, 200);
      assert.deepStrictEqual(cluster.maps['tenant-a'].data, Object.assign({ WEB_NAME: 'tenant-a' }, next));
    });
  });
});

test('a full replace of a site that lacks them is allowed (repair, first save)', function ( ) {
  var cluster = fake_k8s([ { WEB_NAME: 'tenant-a' } ]);
  return with_server(cluster, function (server) {
    return request(server, 'POST', '/environs/tenant-a', { ENABLE: 'careportal' }).then(function (r) {
      assert.strictEqual(r.status, 200);
    });
  });
});

test('a full replace of a missing site still creates it (signup path)', function ( ) {
  var cluster = fake_k8s([ ]);
  return with_server(cluster, function (server) {
    return request(server, 'POST', '/environs/new-site', { mongo: 'mongodb://FAKE/n', API_SECRET: 'FAKE-SECRET-abcdefghijkl' }).then(function (r) {
      assert.strictEqual(r.status, 200);
      assert.strictEqual(cluster.calls.creates.length, 1);
    });
  });
});

// ------------------------------------------------- logs

test('no setting values in the logs of any of these routes', function ( ) {
  var cluster = fake_k8s([ SITE ]);
  return with_server(cluster, function (server, logs) {
    return request(server, 'POST', '/environs/tenant-a/env/CUSTOM_TITLE', { CUSTOM_TITLE: 'x' })
      .then(function ( ) { return request(server, 'POST', '/environs/tenant-a/env/CUSTOM_TITLE', { }); })
      .then(function ( ) { return request(server, 'POST', '/environs/tenant-a', Object.assign({ }, SITE, { ENABLE: 'x' })); })
      .then(function ( ) { return request(server, 'POST', '/environs/tenant-a', { ENABLE: 'x' }); })
      .then(function ( ) {
        var all = logs.join('\n');
        assert.ok(logs.length > 0);
        [ 'FAKE/db', 'FAKE-SECRET', 'FAKE-SA-TOKEN' ].forEach(function (s) {
          assert.ok(all.indexOf(s) < 0, 'log contains ' + s);
        });
      });
  });
});

// ------------------------------------------------- k8s-inspector.js (same routes)

function with_inspector (cluster, fn) {
  var log = console.log;
  console.log = function ( ) { };
  var server = configure_inspector({ name: 'test', k8s: cluster.k8s, MULTIENV_K8S_NAMESPACE: 'default' });
  function done ( ) { console.log = log; server.close( ); }
  return new Promise(function (resolve) { server.listen(0, '127.0.0.1', resolve); })
    .then(function ( ) { return fn(server); })
    .then(function (v) { done( ); return v; }, function (e) { done( ); throw e; });
}

[ '/environs', '/inspect' ].forEach(function (pre) {
  test('inspector ' + pre + ' field POST with no value is refused', function ( ) {
    var cluster = fake_k8s([ SITE ]);
    return with_inspector(cluster, function (server) {
      return request(server, 'POST', pre + '/tenant-a/env/CUSTOM_TITLE', { CUSTOM_TITLE: '' }).then(function (r) {
        assert.strictEqual(r.status, 400);
        assert.strictEqual(cluster.calls.replaces.length, 0);
        intact(cluster);
      });
    });
  });
  test('inspector ' + pre + ' field POST changes only that key', function ( ) {
    var cluster = fake_k8s([ SITE ]);
    return with_inspector(cluster, function (server) {
      return request(server, 'POST', pre + '/tenant-a/env/CUSTOM_TITLE', { CUSTOM_TITLE: 'x', API_SECRET: '' }).then(function (r) {
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(cluster.maps['tenant-a'].data, Object.assign({ }, SITE, { CUSTOM_TITLE: 'x' }));
      });
    });
  });
  test('inspector ' + pre + ' full replace that drops mongo/API_SECRET is refused', function ( ) {
    var cluster = fake_k8s([ SITE ]);
    return with_inspector(cluster, function (server) {
      return request(server, 'POST', pre + '/tenant-a', { ENABLE: 'bridge' }).then(function (r) {
        assert.strictEqual(r.status, 400);
        intact(cluster);
      });
    });
  });
});

// ---------------------------------------------------------------- runner

(function run (i, failed) {
  if (i >= cases.length) {
    console.log(failed ? (failed + ' of ' + cases.length + ' failed') : ('all ' + cases.length + ' passed'));
    process.exit(failed ? 1 : 0);
  }
  var c = cases[i];
  Promise.resolve( ).then(c.fn).then(function ( ) {
    console.log('ok   ' + c.name);
    run(i + 1, failed);
  }, function (err) {
    console.log('FAIL ' + c.name + '\n     ' + (err && err.stack || err).toString().split('\n').slice(0, 4).join('\n     '));
    run(i + 1, failed + 1);
  });
})(0, 0);
