// Existing tenants follow the controller's requests (lib/tenant-requests.js
// and its wiring in k8s-deployment-controller.js).  No cluster: k8s is a fake.
// Run: node test/tenant-requests.test.js

var assert = require('assert');
var http = require('http');
var hc = require('../lib/tenant-healthcheck');
var td = require('../lib/tenant-defaults');
var tr = require('../lib/tenant-requests');
var configure = require('../k8s-deployment-controller');

var REQUESTS = { cpu: '5m', memory: '120Mi' }, LIMITS = { cpu: '500m', memory: '500Mi' };
var ALL = { MULTIENV_TENANT_REQUESTS_ADOPT: '1', MULTIENV_TENANT_HEALTHCHECK: 'pod', MULTIENV_TENANT_DEFAULTS_CONFIGMAP: 'site-defaults' };
var cases = [ ];
function test (name, fn) { cases.push({ name: name, fn: fn }); }
function copy (x) { return JSON.parse(JSON.stringify(x)); }

function apply_patch (doc, ops) {
  doc = copy(doc);
  ops.forEach(function (op) {
    var parts = op.path.split('/').slice(1).map(function (p) { return p.replace(/~1/g, '/').replace(/~0/g, '~'); });
    var key = parts.pop( );
    var parent = parts.reduce(function (o, k) { if (o[k] === undefined) throw new Error('missing ' + op.path); return o[k]; }, doc);
    if (op.op == 'test') assert.deepStrictEqual(parent[key], op.value);
    else if (op.op == 'remove') { if (Array.isArray(parent)) parent.splice(+key, 1); else delete parent[key]; }
    else if (Array.isArray(parent)) { if (key == '-') parent.push(op.value); else parent.splice(+key, 0, op.value); }
    else parent[key] = op.value;
  });
  return doc;
}

function deployment (resources, tenant) {
  var c = { name: 'nightscout', image: 'nightscout/cgm-remote-monitor:latest', envFrom: [ { configMapRef: { name: 'tenant-a', optional: true } } ] };
  if (resources) c.resources = resources;
  return { metadata: { name: 'tenant-a', resourceVersion: '100' },
    spec: { template: { metadata: { labels: { tenant: tenant || 'tenant-a' }, annotations: { } }, spec: { containers: [ c ] } } } };
}
function old ( ) { return { requests: { cpu: '5m', memory: '138Mi' }, limits: copy(LIMITS) }; }

// stale: how many patches fail as if another writer had been faster
function cluster (d, stale) {
  var c = { d: d, patches: [ ], tried: 0 };
  c.appsApi = {
    readNamespacedDeployment: function ( ) { return Promise.resolve({ body: copy(c.d) }); },
    patchNamespacedDeployment: function (name, ns, patch) {
      c.tried++;
      var e = new Error('refused'); e.statusCode = 422;
      if (stale-- > 0) { c.d.metadata.resourceVersion += '1'; return Promise.reject(e); }
      try { c.d = apply_patch(c.d, patch); } catch (x) { return Promise.reject(e); }
      c.patches.push(patch); c.d.metadata.resourceVersion += '1';
      return Promise.resolve({ body: c.d });
    }
  };
  return c;
}

function call (c, env, calls) {
  var server = configure({ name: 'test', appsApi: c.appsApi, consul: { }, k8s: { }, adopt_retry_ms: 1,
    MULTIENV_K8S_NAMESPACE: 'default', MULTIENV_HEALTH_CHECK_SERVICE: 'http://c:3000/', MULTIENV_TENANT_NODEPOOL_TARGET: 'pool',
    MULTIENV_TENANT_REQUESTS_ENABLE: true, MULTIENV_TENANT_LIMITS_ENABLE: true, requests: REQUESTS, limits: LIMITS,
    default: { deployment: { annotations: { }, labels: { } }, configmap: { annotations: { }, labels: { } } },
    healthcheck: hc.config(env), tenant_defaults: td.config(env), tenant_requests: tr.config(env, REQUESTS, LIMITS) });
  return new Promise(function (done) { server.listen(0, '127.0.0.1', done); }).then(function ( ) {
    return calls.reduce(function (p, x) { return p.then(function (out) { return new Promise(function (resolve, reject) {
      var body = x[2] ? JSON.stringify(x[2]) : '';
      var req = http.request({ host: '127.0.0.1', port: server.address( ).port, method: x[0], path: x[1], headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, function (res) {
        var s = ''; res.on('data', function (b) { s += b; }); res.on('end', function ( ) { resolve(out.concat([ { status: res.statusCode, body: s } ])); });
      });
      req.on('error', reject); req.end(body);
    }); }); }, Promise.resolve([ ]));
  }).then(function (v) { server.close( ); return v; }, function (e) { server.close( ); throw e; });
}
var ADOPT = [ 'POST', '/healthchecks/pod/tenant-a/adopt' ], DEFAULTS = [ 'POST', '/tenant-defaults/tenant-a/adopt' ];
var SAVE = [ 'POST', '/sync/updates', { type: 'MODIFIED', object: { metadata: { name: 'tenant-a', resourceVersion: '7' }, data: { } } } ];
function main (c) { return c.d.spec.template.spec.containers[0]; }
function changed (r) { return JSON.parse(r.body).changed; }

test('amounts compare by value, not by text', function ( ) {
  [ [ '1024Mi', '1Gi' ], [ '1000m', '1' ], [ '0.005', '5m' ], [ '125829120', '120Mi' ], [ '1e3', '1k' ] ].forEach(function (p) { assert(tr.same(p[0], p[1]), p.join(' ')); });
  assert(!tr.same('120Mi', '120M')); assert(!tr.same('138Mi', '120Mi')); assert(!tr.same(undefined, '5m')); assert(!tr.same('', '5m'));
});
test('off unless the switch is 1; a bad or too large value stops the boot', function ( ) {
  var on = { MULTIENV_TENANT_REQUESTS_ADOPT: '1' };
  assert.strictEqual(tr.config({ }, REQUESTS, LIMITS), null);
  assert.strictEqual(tr.config({ MULTIENV_TENANT_REQUESTS_ADOPT: '1', MULTIENV_TENANT_REQUESTS_ENABLE: 'false' }, REQUESTS, LIMITS), null);
  assert.deepStrictEqual(tr.config(on, REQUESTS, LIMITS), REQUESTS);
  assert.throws(function ( ) { tr.config(on, { cpu: '5m', memory: '120 MB' }, LIMITS); }, /MEMORY must be/);
  assert.throws(function ( ) { tr.config(on, { cpu: '5m', memory: '600Mi' }, LIMITS); }, /over its limit/);
});
test('one adopt call brings sidecar, defaults and requests in one patch; the next finds nothing', function ( ) {
  var c = cluster(deployment(old( )));
  return call(c, ALL, [ ADOPT, DEFAULTS, ADOPT ]).then(function (r) {
    assert.deepStrictEqual(r.map(changed), [ true, false, false ]); assert.strictEqual(c.patches.length, 1);
    assert.deepStrictEqual(main(c).resources, { requests: REQUESTS, limits: LIMITS });
    assert.strictEqual(c.d.spec.template.spec.containers.length, 2); assert.strictEqual(main(c).envFrom[0].configMapRef.name, 'site-defaults');
    assert(c.d.spec.template.metadata.annotations['updated-at']); assert.strictEqual(c.patches[0][0].path, '/metadata/resourceVersion');
  });
});
test('a site that lacks only the requests gets them, by either route', function ( ) {
  return Promise.all([ ADOPT, DEFAULTS ].map(function (route) {
    var c = cluster(deployment({ requests: copy(REQUESTS), limits: copy(LIMITS) }));
    return call(c, ALL, [ ADOPT ]).then(function ( ) { main(c).resources = old( ); return call(c, ALL, [ route, route ]); }).then(function (r) {
      assert.deepStrictEqual(r.map(changed), [ true, false ]); assert.strictEqual(main(c).resources.requests.memory, '120Mi'); assert.strictEqual(c.d.spec.template.spec.containers.length, 2);
    });
  }));
});
test('no resources, or no requests: added; other requests and the limits stay', function ( ) {
  var on = { MULTIENV_TENANT_REQUESTS_ADOPT: '1' };
  return Promise.all([ [ undefined, { requests: REQUESTS } ], [ { limits: LIMITS }, { requests: REQUESTS, limits: LIMITS } ],
    [ { requests: { memory: '138Mi', 'ephemeral-storage': '1Gi' } }, { requests: { memory: '120Mi', cpu: '5m', 'ephemeral-storage': '1Gi' } } ] ].map(function (p) {
    var c = cluster(deployment(p[0] && copy(p[0])));
    return call(c, on, [ DEFAULTS.slice( ), SAVE ]).then(function (r) { assert.strictEqual(r[0].status, 409); assert.deepStrictEqual(main(c).resources, p[1]); });
  }));
});
test('a saved setting brings them in its one restart', function ( ) {
  var c = cluster(deployment(old( )));
  return call(c, ALL, [ SAVE ]).then(function ( ) { assert.strictEqual(c.patches.length, 1); assert.strictEqual(main(c).resources.requests.memory, '120Mi'); });
});
test('switch off: a save and an adopt leave the requests alone', function ( ) {
  var c = cluster(deployment(old( )));
  return call(c, { MULTIENV_TENANT_HEALTHCHECK: 'pod' }, [ ADOPT, SAVE ]).then(function ( ) { assert.deepStrictEqual(main(c).resources, old( )); assert.strictEqual(c.patches.length, 2); });
});
test('a stale guard is retried and still restarts once', function ( ) {
  var c = cluster(deployment(old( )), 2);
  return call(c, ALL, [ ADOPT ]).then(function (r) { assert.strictEqual(changed(r[0]), true); assert.strictEqual(c.patches.length, 1); assert.strictEqual(c.tried, 3); });
});
test('when adoption fails twice a saved setting still restarts the site', function ( ) {
  var c = cluster(deployment(old( )), 2);
  return call(c, ALL, [ SAVE ]).then(function ( ) { assert.strictEqual(c.patches.length, 1); assert.strictEqual(main(c).resources.requests.memory, '138Mi'); });
});
test('a Deployment that is not this tenant is left alone', function ( ) {
  var c = cluster(deployment(old( ), 'somebody-else'));
  return call(c, ALL, [ ADOPT ]).then(function (r) { assert.strictEqual(r[0].status, 422); assert.strictEqual(c.patches.length, 0); });
});

var log = console.log; console.log = function ( ) { }; console.error = function ( ) { };
cases.reduce(function (p, c) {
  return p.then(c.fn).then(function ( ) { log('ok   ', c.name); }, function (e) { log('FAIL ', c.name, e.stack); process.exitCode = 1; });
}, Promise.resolve( )).then(function ( ) { log(process.exitCode ? 'FAILED' : cases.length + ' passed'); });
