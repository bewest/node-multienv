### `multienv` server

Manage many unique environments for a single tenant server.

## Install

Clone this repo, then: `npm install`

## Running `node master.js`
Running `node master.js` will start a REST API to manage a single tenant process.

### Environment variables

These define how `multienv` will work:

#### `PORT`
> Default: `3434`

The port on which to host the builtin `REST` API.

#### `HOSTEDPORTS`
> Default: `5000`

`multienv` will create many processes, each bound to a new port.
Port assignment will take place by defining the `PORT` variable for each new process.
The port variable assigned to each process is `HOSTEDPORTS` incremented by one
every time a new process is created.



#### `WORKER_ENV`
> Default: `./envs`

`WORKER_ENV` should be a directory.  `multienv` will monitor this directory for
any changes.  Each file represents the unique environment variables defined for
each managed process.  **Added**, **Updated**, or **Removed** from `WORKER_ENV`
represents a process which `multienv` will **create**, **restart**, or
**kill**, respectively.

* **add file** - **create**s, or add a new process with a new config
* **change file** - **restart**s, or update a process with a new config
* **remove file** - **kill**s, or deletes an process


Here is an example `.env` file:
```
CUSTOMCONNSTR_mongo_collection=myentries
MONGO_CONNECTION=mongodb://localhost/mytest
RES=7
```

Eg, the file can be sourced in bash to set environment variables in an active
shell from a file `local.env` with the above contents using `. local.env`.

#### `WORKER_DIR`
> Default: `../cgm-remote-monitor`

`WORKER_DIR` should be a path to a directory.  The directory should the root of
a node js application with a file called `server.js`.  For each **environment**
`multienv` knows about, it will start `node server.js` with those environment
variables defined.  Eg, for an env file called `local.env`, this would be
similar to running `(cd $WORKER_DIR ; . $WORKER_ENV/local.env; node server.js)`,
but all files in `$WORKER_DIR`.

### Behavior
If `WORKER_DIR`'s application fails, `multienv` will try to restart it up to 4
times, and then gives up.

## REST API

There's a built-in REST API, of course, to manage basic CRUD operations.  The
REST API edits and lists the `*.env` text files in `WORKER_ENV`.  It can also
select them by name, or by running cluster id.  It can also create new
environments, which cause new processes to start.

### **GET** `/cluster`
`/cluster` returns a json description of all currently running processes.

### **GET** `/cluster/:id`
`/cluster/:id`  Returns details of process by `id`.
### **GET** `/history`
`/history`
`/cluster` returns a json description of all processes seen by `metaenvdir`.
### **GET** `/environs`
`/environs` returns a json description of all environments found in `WORKER_ENV`.
### **GET** `/environs/:name`
`/environs/:name` returns a json description of environment by `name`.  This is
the name of the environment file relative to `WORKER_ENV`, sans `.env`
extension.
### **POST** `/environs/:name`
**POST** a json object to define a new environment.
`/environs/:name` returns a json description of environment by `name`.
This is the name of the environment file relative to `WORKER_ENV`, sans `.env`
extension.
Returns new environment variables as a json object.
### **DELETE** `/environs/:name`
`/environs/:name` - Delete (and stop a running process for) an environment.
This is the name of the environment file relative to `WORKER_ENV`, sans `.env`
extension.
### **GET** `/environs/:name/env`
`/environs/:name/env`
This is the `name` of the environment file relative to `WORKER_ENV`, sans
`.env` extension.
Get environment variables as a json object.
### **GET** `/environs/:name/env/:field`
`/environs/:name/env/:field` - retrieve value of a single environment variable.
This is the `name` of the environment file relative to `WORKER_ENV`, sans
`.env` extension.
The `field` is the name of the single environment variable.


## `k8s-deployment-controller.js`: tenant Nightscout image

The deployment controller creates one Deployment per tenant ConfigMap, with a
single container named `nightscout`. Its image is chosen in this order (the
first valid value wins):

1. Tenant ConfigMap annotation `ns.mdn.io/nightscout-image`, for a canary
   tenant, e.g.
   `kubectl annotate configmap <tenant> ns.mdn.io/nightscout-image=nightscout/cgm-remote-monitor:latest_dev@sha256:<digest>`
2. Env `MULTIENV_NIGHTSCOUT_IMAGE` on the controller.
3. `nightscout/cgm-remote-monitor:latest` (the previous hardcoded value).

Env `MULTIENV_NIGHTSCOUT_IMAGE_PULL_POLICY` (`Always`, `IfNotPresent` or
`Never`) sets `imagePullPolicy` when present. Otherwise Kubernetes picks the
default (`Always` for `:latest` or untagged images, `IfNotPresent` otherwise).

Values must look like `[registry[:port]/]repo[:tag][@sha256:<64 hex>]`. A
value with whitespace, quotes or other characters is ignored, a log line
starting with `INVALID` is printed, and the next source is used.

When the settings take effect:

* The env default and pull policy apply when a tenant Deployment is
  **created**. Changing `MULTIENV_NIGHTSCOUT_IMAGE` does not roll existing
  tenants.
* The annotation also applies to an existing tenant on the next update of
  its ConfigMap (adding the annotation is itself an update). The applied
  override is stored on the Deployment's pod template under the same
  annotation key. Removing the annotation from the ConfigMap moves the
  tenant back to the env/default image on that update.
* Supplementary ConfigMaps or Secrets that point at a tenant through the
  `tenant` annotation never change its image.
* A new Deployment is not created again when one already exists (ADDED after
  a restart of the dispatcher). That path only bumps `updated-at` and leaves
  the image alone.

Tests: `npm test` (runs `node --test`, needs Node >= 16.17).

## `k8s-deployment-controller.js`: requests of existing tenants

`MULTIENV_TENANT_REQUESTS_CPU` and `MULTIENV_TENANT_REQUESTS_MEMORY` are used
when a tenant's Deployment is created. With `MULTIENV_TENANT_REQUESTS_ADOPT=1`
(off by default) an existing tenant whose requests differ gets them too: at
the next restart the controller makes, or by either adopt route below, in the
same single patch and restart as the sidecar and the site defaults. Turning it
on restarts nothing. Limits and other requests are never changed. Quantities
are compared by value (`1024Mi` is `1Gi`). A value that isn't a quantity, or
is over its limit, stops the controller at boot. To go back, set the old
values and adopt again.

## `k8s-deployment-controller.js`: site defaults ConfigMap

Optional, off by default. Env `MULTIENV_TENANT_DEFAULTS_CONFIGMAP` on the
controller names one operator-managed ConfigMap in the tenants' namespace that
supplies fleet-wide defaults (for example `TRUST_PROXY`) underneath every
tenant's own settings. Unset or empty: rendered Deployments are unchanged. A
value that is not a valid ConfigMap name stops the controller at boot.

When set, each tenant Deployment the controller **creates** gets, on the
`nightscout` container:

```yaml
metadata:
  annotations:
    ns.mdn.io/tenant-defaults: <name>     # on the pod template
...
envFrom:
- configMapRef: { name: <name>, optional: true }   # site defaults, first
- secretRef:    { name: <tenant>-secrets, optional: true }
- configMapRef: { name: <tenant>, optional: true }
```

Precedence: tenant settings arrive through `envFrom`, and for a key present in
several `envFrom` sources Kubernetes uses the last one. The defaults come
first, so the tenant's Secret and ConfigMap override them. `optional: true`
means a missing defaults ConfigMap never stops a pod.

Notes:

* Turning the flag on restarts nothing by itself. Paths that don't restart
  (a re-addition with the same stamp, the `MULTIENV_SYNC_UNSTAMPED` stamp)
  patch exactly what they patch with the flag off.
* One way up to date: every restart the controller makes (a settings change
  through `/sync/updates`, a re-addition that restarts) and either adopt route
  bring an existing tenant everything switched on that it lacks: the defaults
  source, and in pod mode the sidecar, in the same single patch as the
  restart.
* Pods read `envFrom` at start: an edit to the defaults ConfigMap reaches
  each tenant at its next restart, not immediately, and restarts nobody.
* The defaults ConfigMap must not carry the labels the dispatcher watches for
  tenants (`app=tenant,managed=multienv` by default), or it would get a
  Deployment of its own. A tenant with the same name as it never gets it as
  defaults.

```
POST   /tenant-defaults/<tenant>/adopt   # add the defaults source to an existing tenant
DELETE /tenant-defaults/<tenant>/adopt   # remove it
```

Like `/healthchecks/pod/<tenant>/adopt`: one guarded patch with a rolling
restart, no change to the tenant's settings, only for Deployments whose pod
template is labelled `tenant=<tenant>` (else 422), `404` for a missing one.
The response is `{ok, name, changed, ops}`, `changed: false` when already in
that state. `POST` uses only the configured name, never one from the request,
and answers `409` when `MULTIENV_TENANT_DEFAULTS_CONFIGMAP` is unset. `DELETE`
removes the configured name and the one recorded in the pod-template
annotation, so it also works after the flag is turned off. To rename the
ConfigMap, `DELETE` with the old name configured before changing it.

Either `POST` adopts everything in one restart: `/healthchecks/pod/<tenant>/adopt`
also adds the defaults source when the flag is set, and
`/tenant-defaults/<tenant>/adopt` also adds the sidecar when
`MULTIENV_TENANT_HEALTHCHECK=pod`. The other route then answers
`changed: false`. Each `DELETE` removes only its own part.
