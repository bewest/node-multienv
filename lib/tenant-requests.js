'use strict';

// Optional: existing tenant Deployments follow the controller's own CPU and
// memory requests (MULTIENV_TENANT_REQUESTS_CPU, MULTIENV_TENANT_REQUESTS_MEMORY).
//
// template_deployment uses them only when it creates a Deployment, so a
// changed setting reaches new tenants and nobody else.  With
// MULTIENV_TENANT_REQUESTS_ADOPT=1 a tenant whose requests differ is brought
// up to date the next time the controller restarts it, or by either adopt
// route, in the same single patch as the sidecar and the site defaults.
// Unset (the default): nothing changes.  Turning it on restarts nothing.
// Limits are never touched.  To go back, set the old values and adopt again.
//
// Pure functions only, so they can be unit tested without a cluster.

var CONTAINER_NAME = require('./nightscout-image').CONTAINER_NAME;
var KEYS = [ 'cpu', 'memory' ];
var UNITS = { '': 1, n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18,
  Ki: 1024, Mi: Math.pow(1024, 2), Gi: Math.pow(1024, 3), Ti: Math.pow(1024, 4), Pi: Math.pow(1024, 5), Ei: Math.pow(1024, 6) };

// A Kubernetes quantity as a number, or NaN.  Kubernetes may store a
// quantity in another form than it was given (1024Mi becomes 1Gi), so
// comparing text would find a difference, and restart, every time.
function amount (quantity) {
  var m = /^([0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE]([+-]?[0-9]+)|(n|u|m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei))?$/.exec(String(quantity));
  return m ? parseFloat(m[1]) * (m[2] ? Math.pow(10, +m[2]) : UNITS[m[3] || '']) : NaN;
}

function same (a, b) {
  var x = amount(a), y = amount(b);
  return x == y || Math.abs(x - y) <= 1e-9 * Math.max(x, y);
}

// The requests to adopt, or null when the feature is off.  Values the API
// server would refuse stop the controller at boot, not one tenant at a time.
function config (env, requests, limits) {
  if (!env || env.MULTIENV_TENANT_REQUESTS_ADOPT != '1' || env.MULTIENV_TENANT_REQUESTS_ENABLE == 'false') return null;
  var limited = env.MULTIENV_TENANT_LIMITS_ENABLE != 'false';
  KEYS.forEach(function (k) {
    if (!(amount(requests[k]) > 0)) throw new Error('MULTIENV_TENANT_REQUESTS_' + k.toUpperCase( ) + ' must be a quantity like 5m or 120Mi');
    if (limited && amount(requests[k]) > amount(limits[k])) throw new Error('MULTIENV_TENANT_REQUESTS_' + k.toUpperCase( ) + ' is over its limit');
  });
  return { cpu: requests.cpu, memory: requests.memory };
}

// JSON patch ops giving the nightscout container the wanted requests; [] when
// it has them or there is no such container.  Other requests are kept.  The
// caller adds the restart and the resourceVersion guard.
function adopt_ops (deployment, wanted) {
  var t = deployment && deployment.spec && deployment.spec.template;
  var containers = (t && t.spec && t.spec.containers) || [ ];
  var i = containers.findIndex(function (c) { return c.name == CONTAINER_NAME; });
  if (!wanted || i < 0) return [ ];
  var resources = containers[i].resources;
  var now = (resources && resources.requests) || { };
  var differ = KEYS.filter(function (k) { return !same(now[k], wanted[k]); });
  if (!differ.length) return [ ];
  var path = '/spec/template/spec/containers/' + i;
  var requests = Object.assign({ }, now);
  differ.forEach(function (k) { requests[k] = wanted[k]; });
  return [
    { op: 'test', path: path + '/name', value: CONTAINER_NAME },
    resources ? { op: 'add', path: path + '/resources/requests', value: requests } : { op: 'add', path: path + '/resources', value: { requests: requests } }
  ];
}

module.exports = { amount: amount, same: same, config: config, adopt_ops: adopt_ops };
