'use strict';

// Optional fleet-wide "site defaults" ConfigMap for tenant Deployments.
//
// MULTIENV_TENANT_DEFAULTS_CONFIGMAP names one operator-managed ConfigMap in
// the tenants' namespace.  Unset or empty (the default): nothing changes and
// rendered Deployments are identical to before.  Set: every tenant Deployment
// the controller creates gets it as the FIRST envFrom source of the
// nightscout container, with optional: true, so a missing ConfigMap never
// stops a pod.
//
// Precedence: tenant settings reach the container through envFrom (the
// `<name>-secrets` Secret, then the tenant's own `<name>` ConfigMap), and for
// a key present in more than one envFrom source Kubernetes uses the last one.
// The defaults come first, so the tenant's Secret and ConfigMap override
// them.  Explicit `env` entries (none today) would override all of envFrom.
//
// Turning the flag on restarts nothing by itself.  An existing Deployment
// gets the source the next time the controller restarts it (a settings
// change), or when adopted through either adopt route; in each case in the
// same single patch as the restart and, in pod mode, the sidecar.
// The pod template also carries ANNOTATION=<configmap name>, so a later
// unadopt knows what to remove even after the flag is turned off.
//
// Pure functions only, so they can be unit tested without a cluster.

var CONTAINER_NAME = require('./nightscout-image').CONTAINER_NAME;
var ANNOTATION = 'ns.mdn.io/tenant-defaults';
// DNS-1123 subdomain, as Kubernetes requires of a ConfigMap name
var NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

// The configured ConfigMap name, or '' when the feature is off.  A malformed
// name stops the controller at boot rather than render Deployments the API
// server would refuse.
function config (env) {
  var name = String((env && env.MULTIENV_TENANT_DEFAULTS_CONFIGMAP) || '').trim( );
  if (name && (name.length > 253 || !NAME_RE.test(name))) {
    throw new Error('MULTIENV_TENANT_DEFAULTS_CONFIGMAP must be a valid ConfigMap name');
  }
  return name;
}

function source (name) {
  return { configMapRef: { name: name, optional: true } };
}

function is_source (entry, name) {
  return !!(entry && entry.configMapRef && entry.configMapRef.name == name);
}

function escape (key) {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}

// Adds the source and annotation to a Deployment built by template_deployment.
// The tenant's own ConfigMap is never treated as its defaults.
function inject (template, name) {
  if (!name || name == template.metadata.name) return template;
  var pod = template.spec.template;
  pod.metadata.annotations[ANNOTATION] = name;
  pod.spec.containers.forEach(function (c) {
    if (c.name != CONTAINER_NAME || (c.envFrom || [ ]).some(function (e) { return is_source(e, name); })) return;
    c.envFrom = [ source(name) ].concat(c.envFrom || [ ]);
  });
  return template;
}

function pod_template (deployment) {
  return deployment && deployment.spec && deployment.spec.template;
}

function container_index (deployment) {
  var t = pod_template(deployment);
  var containers = (t && t.spec && t.spec.containers) || [ ];
  for (var i = 0; i < containers.length; i++) {
    if (containers[i].name == CONTAINER_NAME) return i;
  }
  return -1;
}

// Names of the defaults sources a Deployment may carry: the configured one
// and the one recorded on its pod template.  Never the tenant's own name.
function names_for (deployment, name) {
  var t = pod_template(deployment);
  var recorded = t && t.metadata && t.metadata.annotations && t.metadata.annotations[ANNOTATION];
  var tenant = deployment && deployment.metadata && deployment.metadata.name;
  return [ name, recorded ].filter(function (n, i, all) { return n && n != tenant && all.indexOf(n) == i; });
}

// JSON patch ops adding the source (first in envFrom) and the annotation;
// [] when it is already there or there is no nightscout container.  The
// caller adds the restart and the resourceVersion guard.
function adopt_ops (deployment, name) {
  var i = container_index(deployment);
  if (!name || i < 0 || name == deployment.metadata.name) return [ ];
  var t = pod_template(deployment);
  var c = t.spec.containers[i];
  if ((c.envFrom || [ ]).some(function (e) { return is_source(e, name); })) return [ ];
  var path = '/spec/template/spec/containers/' + i;
  var ops = [ { op: 'test', path: path + '/name', value: CONTAINER_NAME } ];
  if (Array.isArray(c.envFrom)) {
    ops.push({ op: 'add', path: path + '/envFrom/0', value: source(name) });
  } else {
    ops.push({ op: 'add', path: path + '/envFrom', value: [ source(name) ] });
  }
  return ops.concat(annotation_op(t, name));
}

// JSON patch ops removing every defaults source (configured or recorded) and
// the annotation; [] when there is none.  Each remove is preceded by a test
// of the element it removes.
function unadopt_ops (deployment, name) {
  var i = container_index(deployment);
  var t = pod_template(deployment);
  var names = names_for(deployment, name);
  var ops = [ ];
  if (i >= 0) {
    var path = '/spec/template/spec/containers/' + i + '/envFrom/';
    var envFrom = t.spec.containers[i].envFrom || [ ];
    // highest index first, so earlier removes don't shift later ones
    for (var j = envFrom.length - 1; j >= 0; j--) {
      if (!names.some(function (n) { return is_source(envFrom[j], n); })) continue;
      ops.push({ op: 'test', path: path + j, value: envFrom[j] });
      ops.push({ op: 'remove', path: path + j });
    }
  }
  var annotations = t && t.metadata && t.metadata.annotations;
  if (annotations && ANNOTATION in annotations) {
    ops.push({ op: 'remove', path: '/spec/template/metadata/annotations/' + escape(ANNOTATION) });
  }
  return ops;
}

// Sets the annotation.  When the pod template has no annotations yet the
// restart ops add the whole object, and with_restart puts it in there.
function annotation_op (t, name) {
  if (t.metadata && t.metadata.annotations) {
    return [ { op: 'add', path: '/spec/template/metadata/annotations/' + escape(ANNOTATION), value: name } ];
  }
  return [ ];
}

// The restart ops plus the change, as one patch.  restart_ops comes from
// lib/tenant-healthcheck.js; when the pod template had no annotations it
// adds the annotations object, so the defaults annotation goes inside it.
function with_restart (deployment, restart, ops, name) {
  var t = pod_template(deployment);
  if (name && !(t.metadata && t.metadata.annotations) && restart[0] && restart[0].path == '/spec/template/metadata/annotations') {
    restart = [ { op: restart[0].op, path: restart[0].path, value: Object.assign({ }, restart[0].value, { [ANNOTATION]: name }) } ];
  }
  return restart.concat(ops);
}

// Safe summary for boot logs.
function describe (name) {
  return { configmap: name || null, enabled: !!name };
}

module.exports = {
  ANNOTATION: ANNOTATION,
  config: config,
  source: source,
  inject: inject,
  names_for: names_for,
  adopt_ops: adopt_ops,
  unadopt_ops: unadopt_ops,
  with_restart: with_restart,
  describe: describe
};
