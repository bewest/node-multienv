
// Site defaults ConfigMap (lib/tenant-defaults.js and its wiring in
// k8s-deployment-controller.js).  No cluster: k8s is a fake.
// Run: node test/tenant-defaults.test.js
//
// Negative controls (each was run and fails):
// - append the defaults after the tenant sources instead of first: "flag on
//   renders ..." and "tenant settings win" fail;
// - inject even when the name is '': "flag off renders 7deafde" fails;
// - drop the defaults from restart_deployment: the "restart brings it up to
//   date" cases fail; restart when nothing else would: the "no restart of its
//   own" cases fail.

var assert = require('assert');
var http = require('http');
var hc = require('../lib/tenant-healthcheck');
var td = require('../lib/tenant-defaults');
var configure = require('../k8s-deployment-controller');

var DEFAULTS = 'site-defaults';
var CONFIG_RV = 'multienv.t1pal.org/config-rv';
var cases = [ ];
function test (name, fn) { cases.push({ name: name, fn: fn }); }

// RFC 6902 subset: add, remove, test (with ~0/~1 unescaping)
function apply_patch (doc, ops) {
  doc = JSON.parse(JSON.stringify(doc));
  ops.forEach(function (op) {
    var parts = op.path.split('/').slice(1).map(function (p) { return p.replace(/~1/g, '/').replace(/~0/g, '~'); });
    var key = parts.pop();
    var parent = parts.reduce(function (o, k) { if (o[k] === undefined) throw new Error('missing ' + op.path); return o[k]; }, doc);
    if (op.op == 'test') assert.deepStrictEqual(parent[key], op.value, 'test op failed at ' + op.path);
    else if (op.op == 'remove') { if (Array.isArray(parent)) parent.splice(+key, 1); else delete parent[key]; }
    else if (Array.isArray(parent)) { if (key == '-') parent.push(op.value); else parent.splice(+key, 0, op.value); }
    else parent[key] = op.value;
  });
  return doc;
}

function deployment (opts) {
  opts = opts || { };
  var meta = { labels: { tenant: 'tenant-a' } };
  if (!opts.noAnnotations) meta.annotations = { 'managed-by': 'x' };
  var envFrom = [ { secretRef: { name: 'tenant-a-secrets', optional: true } }, { configMapRef: { name: 'tenant-a', optional: true } } ];
  return {
    metadata: { name: 'tenant-a', resourceVersion: '100', annotations: opts.stamp ? { [CONFIG_RV]: opts.stamp } : undefined },
    spec: { template: { metadata: meta, spec: { containers: [ { name: 'nightscout', image: 'nightscout/cgm-remote-monitor:latest', envFrom: envFrom } ] } } }
  };
}

function fake_cluster (existing) {
  var calls = { patches: [ ], creates: [ ] };
  var deployments = { };
  (existing || [ ]).forEach(function (d) { deployments[d.metadata.name] = JSON.parse(JSON.stringify(d)); });
  function not_found ( ) {
    var err = new Error('HTTP request failed'); err.statusCode = 404;
    err.response = { statusCode: 404, request: { headers: { Authorization: 'Bearer FAKE-SA-TOKEN' } } };
    return err;
  }
  var appsApi = {
    readNamespacedDeployment: function (name) {
      return deployments[name] ? Promise.resolve({ body: JSON.parse(JSON.stringify(deployments[name])) }) : Promise.reject(not_found( ));
    },
    createNamespacedDeployment: function (ns, body) {
      calls.creates.push(JSON.parse(JSON.stringify(body)));
      if (deployments[body.metadata.name]) {
        var err = new Error('conflict'); err.statusCode = 409; err.response = { statusCode: 409 }; err.body = { code: 409 };
        return Promise.reject(err);
      }
      deployments[body.metadata.name] = body;
      return Promise.resolve({ body: body });
    },
    patchNamespacedDeployment: function (name, ns, patch) {
      calls.patches.push(patch);
      try {
        deployments[name] = apply_patch(deployments[name], patch);
      } catch (e) {
        var e2 = new Error('patch failed'); e2.statusCode = 422; e2.response = { statusCode: 422 };
        return Promise.reject(e2);
      }
      deployments[name].metadata.resourceVersion = String(+deployments[name].metadata.resourceVersion + 1);
      return Promise.resolve({ body: deployments[name] });
    }
  };
  return { appsApi: appsApi, calls: calls, deployments: deployments };
}

// same options as tenant-healthcheck.test.js, so the 7deafde fixture applies
function with_server (cluster, env, fn) {
  var server = configure({
    name: 'test', appsApi: cluster.appsApi, consul: { }, k8s: { },
    MULTIENV_K8S_NAMESPACE: 'default', MULTIENV_HEALTH_CHECK_SERVICE: 'http://c:3000/',
    MULTIENV_TENANT_NODEPOOL_TARGET: 'pool', MULTIENV_TENANT_REQUESTS_ENABLE: true, MULTIENV_TENANT_LIMITS_ENABLE: true,
    requests: { cpu: '5m', memory: '120Mi' }, limits: { cpu: '500m', memory: '500Mi' },
    default: { deployment: { annotations: { 'managed-by': 'x' }, labels: { managed: 'multienv' } },
               configmap: { annotations: { }, labels: { } } },
    MULTIENV_SYNC_UNSTAMPED: env.MULTIENV_SYNC_UNSTAMPED,
    healthcheck: hc.config(env),
    tenant_defaults: td.config(env)
  });
  return new Promise(function (resolve) { server.listen(0, '127.0.0.1', resolve); })
    .then(function ( ) { return fn(server); })
    .then(function (v) { server.close( ); return v; }, function (e) { server.close( ); throw e; });
}

function request (server, method, path, body) {
  return new Promise(function (resolve, reject) {
    var payload = body ? JSON.stringify(body) : '';
    var req = http.request({ host: '127.0.0.1', port: server.address( ).port, method: method, path: path,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, function (res) {
      var chunks = '';
      res.on('data', function (c) { chunks += c; });
      res.on('end', function ( ) { resolve({ status: res.statusCode, body: chunks }); });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function ON (extra) { return Object.assign({ MULTIENV_TENANT_DEFAULTS_CONFIGMAP: DEFAULTS }, extra || { }); }

function render (env, name) {
  var cluster = fake_cluster( );
  return with_server(cluster, env, function (server) {
    return request(server, 'POST', '/sync/additions', { type: 'ADDED', object: { metadata: { name: name || 'tenant-b' } } });
  }).then(function ( ) { return cluster.calls.creates[0]; });
}

// Kubernetes envFrom semantics: later sources overwrite earlier keys.
function resolve_env (container, data) {
  var env = { };
  container.envFrom.forEach(function (s) { Object.assign(env, data[(s.configMapRef || s.secretRef).name] || { }); });
  return env;
}

function strip_updated_at (patches) {
  return JSON.parse(JSON.stringify(patches, function (k, v) { return k == 'updated-at' ? 'T' : (k == 'value' && typeof v == 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? 'T' : v); }));
}

// ---------------------------------------------------------------- config

test('config: unset or empty is off, a valid name is kept, a malformed one stops boot', function ( ) {
  assert.strictEqual(td.config({ }), '');
  assert.strictEqual(td.config({ MULTIENV_TENANT_DEFAULTS_CONFIGMAP: '' }), '');
  assert.strictEqual(td.config({ MULTIENV_TENANT_DEFAULTS_CONFIGMAP: 'site-defaults' }), 'site-defaults');
  [ 'Site_Defaults', 'a b', '-x', 'x'.repeat(254) ].forEach(function (bad) {
    assert.throws(function ( ) { td.config({ MULTIENV_TENANT_DEFAULTS_CONFIGMAP: bad }); }, /MULTIENV_TENANT_DEFAULTS_CONFIGMAP/);
  });
});

// ---------------------------------------------------------------- render

test('flag off renders 7deafde, field for field, and byte for byte the same as without the option', function ( ) {
  return render({ }).then(function (created) {
    assert.deepStrictEqual(JSON.parse(JSON.stringify(created)), require('./fixtures/template-7deafde.json'));
    return render({ MULTIENV_TENANT_DEFAULTS_CONFIGMAP: '' }).then(function (again) {
      assert.strictEqual(JSON.stringify(again), JSON.stringify(created));
    });
  });
});

test('flag on renders the optional defaults first in envFrom, plus the annotation, and nothing else', function ( ) {
  return render(ON( )).then(function (created) {
    var expected = JSON.parse(JSON.stringify(require('./fixtures/template-7deafde.json')));
    expected.spec.template.metadata.annotations[td.ANNOTATION] = DEFAULTS;
    expected.spec.template.spec.containers[0].envFrom.unshift({ configMapRef: { name: DEFAULTS, optional: true } });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(created)), expected);
  });
});

test('tenant settings win over the defaults (envFrom: last source wins)', function ( ) {
  return render(ON( )).then(function (created) {
    var env = resolve_env(created.spec.template.spec.containers[0], {
      'site-defaults': { TRUST_PROXY: 'true', INSECURE_USE_HTTP: 'true', API_SECRET: 'from-defaults' },
      'tenant-b-secrets': { API_SECRET: 'from-secret' },
      'tenant-b': { INSECURE_USE_HTTP: 'false' }
    });
    assert.deepStrictEqual(env, { TRUST_PROXY: 'true', INSECURE_USE_HTTP: 'false', API_SECRET: 'from-secret' });
  });
});

test('flag on composes with the pod-healthcheck sidecar: only nightscout gets the defaults', function ( ) {
  return render(ON({ MULTIENV_TENANT_HEALTHCHECK: 'pod' })).then(function (created) {
    var cs = created.spec.template.spec.containers;
    assert.deepStrictEqual(cs.map(function (c) { return c.name; }), [ 'nightscout', 'pod-healthcheck' ]);
    assert.deepStrictEqual(cs[0].envFrom[0], { configMapRef: { name: DEFAULTS, optional: true } });
    assert.ok(!cs[1].envFrom);
  });
});

test('a tenant with the same name as the defaults ConfigMap does not get it twice', function ( ) {
  return render(ON( ), DEFAULTS).then(function (created) {
    assert.strictEqual(created.spec.template.spec.containers[0].envFrom.length, 2);
    assert.ok(!(td.ANNOTATION in created.spec.template.metadata.annotations));
  });
});

// ---------------------------------------------------------------- adopt routes

test('adopt: POST adds, is idempotent, DELETE removes, is idempotent; one restart each', function ( ) {
  var cluster = fake_cluster([ deployment( ) ]);
  return with_server(cluster, ON( ), function (server) {
    return request(server, 'POST', '/tenant-defaults/tenant-a/adopt').then(function (res) {
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(JSON.parse(res.body), { ok: true, name: 'tenant-a', changed: true, ops: 5 });
      var d = cluster.deployments['tenant-a'];
      assert.deepStrictEqual(d.spec.template.spec.containers[0].envFrom.map(function (s) { return (s.configMapRef || s.secretRef).name; }),
        [ DEFAULTS, 'tenant-a-secrets', 'tenant-a' ]);
      assert.strictEqual(d.spec.template.spec.containers[0].envFrom[0].configMapRef.optional, true);
      assert.strictEqual(d.spec.template.metadata.annotations[td.ANNOTATION], DEFAULTS);
      assert.ok(d.spec.template.metadata.annotations['updated-at']);
      assert.strictEqual(cluster.calls.patches[0][0].op, 'test');
      return request(server, 'POST', '/tenant-defaults/tenant-a/adopt');
    }).then(function (res) {
      assert.deepStrictEqual(JSON.parse(res.body), { ok: true, name: 'tenant-a', changed: false });
      return request(server, 'DELETE', '/tenant-defaults/tenant-a/adopt');
    }).then(function (res) {
      assert.strictEqual(res.status, 200);
      assert.strictEqual(JSON.parse(res.body).changed, true);
      var t = cluster.deployments['tenant-a'].spec.template;
      assert.deepStrictEqual(t.spec.containers[0].envFrom, deployment( ).spec.template.spec.containers[0].envFrom);
      assert.ok(!(td.ANNOTATION in t.metadata.annotations));
      return request(server, 'DELETE', '/tenant-defaults/tenant-a/adopt');
    }).then(function (res) {
      assert.deepStrictEqual(JSON.parse(res.body), { ok: true, name: 'tenant-a', changed: false });
      assert.strictEqual(cluster.calls.patches.length, 2);
    });
  });
});

test('adopt: works on a pod template without annotations or envFrom', function ( ) {
  var d = deployment({ noAnnotations: true });
  delete d.spec.template.spec.containers[0].envFrom;
  var cluster = fake_cluster([ d ]);
  return with_server(cluster, ON( ), function (server) {
    return request(server, 'POST', '/tenant-defaults/tenant-a/adopt').then(function (res) {
      assert.strictEqual(JSON.parse(res.body).changed, true);
      var t = cluster.deployments['tenant-a'].spec.template;
      assert.deepStrictEqual(t.spec.containers[0].envFrom, [ { configMapRef: { name: DEFAULTS, optional: true } } ]);
      assert.strictEqual(t.metadata.annotations[td.ANNOTATION], DEFAULTS);
      assert.ok(t.metadata.annotations['updated-at']);
    });
  });
});

test('adopt: a missing site is a 404 summary, no token, and the controller keeps serving', function ( ) {
  var cluster = fake_cluster( );
  return with_server(cluster, ON( ), function (server) {
    return request(server, 'POST', '/tenant-defaults/nope/adopt').then(function (res) {
      assert.strictEqual(res.status, 404);
      assert.deepStrictEqual(JSON.parse(res.body), { ok: false, name: 'nope', status: 404 });
      assert.ok(res.body.indexOf('FAKE-SA-TOKEN') < 0);
      return request(server, 'DELETE', '/tenant-defaults/nope/adopt');
    }).then(function (res) {
      assert.strictEqual(res.status, 404);
      return request(server, 'GET', '/about/server/status');
    }).then(function (res) {
      assert.strictEqual(res.status, 200);
    });
  });
});

test('adopt: refuses a deployment that is not tenant=<name>', function ( ) {
  var d = deployment( ); delete d.spec.template.metadata.labels.tenant;
  var cluster = fake_cluster([ d ]);
  return with_server(cluster, ON( ), function (server) {
    return request(server, 'POST', '/tenant-defaults/tenant-a/adopt').then(function (res) {
      assert.strictEqual(res.status, 422);
      assert.strictEqual(cluster.calls.patches.length, 0);
    });
  });
});

test('adopt: POST with the flag unset is a 409 and patches nothing; DELETE still removes what the annotation records', function ( ) {
  var cluster = fake_cluster([ deployment( ) ]);
  return with_server(cluster, ON( ), function (server) {
    return request(server, 'POST', '/tenant-defaults/tenant-a/adopt');
  }).then(function ( ) {
    var before = cluster.calls.patches.length;
    return with_server(cluster, { }, function (server) {
      return request(server, 'POST', '/tenant-defaults/tenant-a/adopt').then(function (res) {
        assert.strictEqual(res.status, 409);
        assert.deepStrictEqual(JSON.parse(res.body), { ok: false, name: 'tenant-a', reason: 'MULTIENV_TENANT_DEFAULTS_CONFIGMAP is not set' });
        assert.strictEqual(cluster.calls.patches.length, before);
        return request(server, 'DELETE', '/tenant-defaults/tenant-a/adopt');
      }).then(function (res) {
        assert.strictEqual(JSON.parse(res.body).changed, true);
        var t = cluster.deployments['tenant-a'].spec.template;
        assert.strictEqual(t.spec.containers[0].envFrom.length, 2);
        assert.ok(!(td.ANNOTATION in t.metadata.annotations));
      });
    });
  });
});

test('adopt: either POST adopts both in one patch; each DELETE removes only its own', function ( ) {
  var cluster = fake_cluster([ deployment( ) ]);
  return with_server(cluster, ON({ MULTIENV_TENANT_HEALTHCHECK: 'pod' }), function (server) {
    return request(server, 'POST', '/healthchecks/pod/tenant-a/adopt').then(function (res) {
      assert.strictEqual(JSON.parse(res.body).changed, true);
      assert.strictEqual(cluster.calls.patches.length, 1);
      return request(server, 'POST', '/tenant-defaults/tenant-a/adopt');
    }).then(function (res) {
      assert.strictEqual(JSON.parse(res.body).changed, false);
      assert.strictEqual(cluster.calls.patches.length, 1);
      var cs = cluster.deployments['tenant-a'].spec.template.spec.containers;
      assert.deepStrictEqual(cs.map(function (c) { return c.name; }), [ 'nightscout', 'pod-healthcheck' ]);
      assert.strictEqual(cs[0].envFrom[0].configMapRef.name, DEFAULTS);
      return request(server, 'DELETE', '/healthchecks/pod/tenant-a/adopt');
    }).then(function (res) {
      assert.strictEqual(JSON.parse(res.body).changed, true);
      var cs = cluster.deployments['tenant-a'].spec.template.spec.containers;
      assert.deepStrictEqual(cs.map(function (c) { return c.name; }), [ 'nightscout' ]);
      assert.strictEqual(cs[0].envFrom[0].configMapRef.name, DEFAULTS);
      return request(server, 'DELETE', '/tenant-defaults/tenant-a/adopt');
    }).then(function (res) {
      assert.strictEqual(JSON.parse(res.body).changed, true);
      return request(server, 'POST', '/healthchecks/pod/tenant-a/adopt');
    }).then(function (res) {
      assert.strictEqual(JSON.parse(res.body).changed, true);
      var cs = cluster.deployments['tenant-a'].spec.template.spec.containers;
      assert.deepStrictEqual(cs.map(function (c) { return c.name; }), [ 'nightscout', 'pod-healthcheck' ]);
      assert.strictEqual(cs[0].envFrom[0].configMapRef.name, DEFAULTS);
    });
  });
});

// ---------------------------------------------------------------- one way up to date

// Turning the flag on never restarts a site by itself: a path that doesn't
// restart patches exactly what it patches with the flag off.  A restart the
// controller makes anyway brings the site up to date with the defaults, in
// the same single patch (as it brings the sidecar in pod mode).
var SCENARIOS = [
  { name: 're-addition, same stamp (no patch)', env: { }, stamp: '42', path: '/sync/additions', type: 'ADDED', restarts: false },
  { name: 're-addition, unstamped, MULTIENV_SYNC_UNSTAMPED=stamp (stamp only)', env: { MULTIENV_SYNC_UNSTAMPED: 'stamp' }, path: '/sync/additions', type: 'ADDED', restarts: false },
  { name: 're-addition, unstamped (the existing one-time restart)', env: { }, path: '/sync/additions', type: 'ADDED', restarts: true },
  { name: 're-addition, changed stamp', env: { }, stamp: '41', path: '/sync/additions', type: 'ADDED', restarts: true },
  { name: '/sync/updates restart', env: { }, stamp: '41', path: '/sync/updates', type: 'MODIFIED', restarts: true },
  { name: '/sync/updates restart, pod mode', env: { MULTIENV_TENANT_HEALTHCHECK: 'pod' }, stamp: '41', path: '/sync/updates', type: 'MODIFIED', restarts: true }
];

SCENARIOS.forEach(function (sc) {
  test((sc.restarts ? 'restart brings it up to date: ' : 'no restart of its own: ') + sc.name, function ( ) {
    function run (env) {
      var cluster = fake_cluster([ deployment({ stamp: sc.stamp }) ]);
      return with_server(cluster, env, function (server) {
        var cm = { metadata: { name: 'tenant-a', resourceVersion: '42' }, data: { } };
        return request(server, 'POST', sc.path, { type: sc.type, object: cm });
      }).then(function (res) {
        assert.strictEqual(res.status, 200);
        var envFrom = cluster.deployments['tenant-a'].spec.template.spec.containers[0].envFrom;
        return { patches: strip_updated_at(cluster.calls.patches), defaults: envFrom.some(function (s) { return s.configMapRef && s.configMapRef.name == DEFAULTS; }) };
      });
    }
    return Promise.all([ run(sc.env), run(ON(sc.env)) ]).then(function (both) {
      assert.strictEqual(both[0].defaults, false);
      if (sc.restarts) {
        assert.strictEqual(both[1].defaults, true, 'defaults added on the restart');
        assert.strictEqual(both[1].patches.length, both[0].patches.length, 'in the same patch, not an extra one');
      } else {
        assert.deepStrictEqual(both[1].patches, both[0].patches);
        assert.strictEqual(both[1].defaults, false);
        if (sc.stamp == '42') assert.strictEqual(both[1].patches.length, 0);
      }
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
