// Guards for writes to a tenant's settings ConfigMap, shared by
// k8s-deployment-controller.js and k8s-inspector.js.
//
// A one-setting save (POST .../env/FIELD) with an empty or missing value used
// to fall through to a full replace, leaving the site with only WEB_NAME.
// Without mongo and API_SECRET the site has no database and the dashboard
// refuses to open it.

// Keys a full replace may not drop from a site that has them.
function protected_keys (env) {
  return ((env || process.env).MULTIENV_PROTECTED_KEYS || 'mongo,API_SECRET')
    .split(',').map(function (k) { return k.trim( ); }).filter(Boolean);
}

// A value for one setting: a non-empty string, or a number or boolean
// (stored as a string).  undefined, null, '', objects and arrays are not.
function field_value (v) {
  if (typeof v == 'number' || typeof v == 'boolean') return String(v);
  if (typeof v == 'string' && v !== '') return v;
  return undefined;
}

// Protected keys the site has (non-empty) that next_data would drop or blank.
function dropped (had, next_data, keys) {
  had = had || { };
  return keys.filter(function (k) {
    return field_value(had[k]) !== undefined && field_value(next_data[k]) === undefined;
  });
}

function refuse (res, next, status, message) {
  res.send(status, { code: status, message: message });
  next(false);
}

// Route step after suggest: refuses (400) a field write without a usable
// value, or to WEB_NAME; otherwise sets req.field_value.
function require_field_value (req, res, next) {
  var field = req.params.field;
  var value = field_value(req.suggestion[field]);
  if (field == 'WEB_NAME' || value === undefined) {
    console.log('refused field update', { name: req.params.name, field: field, type: typeof req.suggestion[field] });
    return refuse(res, next, 400, 'a non-empty value for ' + field + ' is required; nothing was changed');
  }
  req.field_value = value;
  next( );
}

exports.protected_keys = protected_keys;
exports.field_value = field_value;
exports.dropped = dropped;
exports.refuse = refuse;
exports.require_field_value = require_field_value;
