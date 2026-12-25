
var restify = require('restify');
var bunyan = require('bunyan');
var _ = require('lodash');
// never send or log raw k8s client results/errors: they carry the
// service-account token (OPS-039, D-009)
var k8s_safe = require('./lib/k8s-safe');
var configmap_guard = require('./lib/configmap-guard');

function configure (opts) {

  var k8s = opts.k8s;
  var selected_namespace = opts.MULTIENV_K8S_NAMESPACE;

  var server = restify.createServer(opts);

  server.on('after', restify.plugins.auditLogger({
    log: bunyan.createLogger({
      name: 'audit',
      stream: process.stdout
    }),
    event: 'after'
  }));
  server.use(restify.plugins.queryParser( ));
  server.use(restify.plugins.bodyParser( ));

  // 

  function suggest (req, res, next) {
    var data = _.extend({ WEB_NAME: req.params.name }, req.query);
    data = _.extend(data, req.body);
    req.suggestion = data;
    next( );
  }

  function template_config_map (data) {
    return { kind: "ConfigMap"
    , metadata: { name: data.WEB_NAME, labels: { managed: 'multienv', app: 'tenant' } }
    , data: data
    };
  }

  function suggest_config_map (req, res, next) {
    req.configmap = template_config_map(req.suggestion);
    next( );
  }

  function fetch_config_map (req, res, next) {
    k8s.readNamespacedConfigMap(req.params.name, selected_namespace).then(function (result) {
      res.result = result.body;
      next( );
    }).catch(k8s_safe.fail(next));
  }

  function format_result (req, res, next) {
    res.send(res.result);
    res.end( );
    next( );
  }

  function format_multienv_compatible_result (req, res, next) {
    res.result.custom_env = res.result.data;
    res.result.state = 'persisted';
    delete res.result.data;
    /*
    var v = {
      id: worker.id || null
    , custom_env: worker.custom_env
    , state: worker.state || 'missing'
    , isDead: worker.isDead && worker.isDead( )
    // , url: "http://" + [ 'localhost', worker.custom_env.PORT ].join(':') + '/'
    // , status_url: "http://" + [ 'localhost', worker.custom_env.PORT ].join(':') + '/api/v1/status.json'
    };
    */
    next( );
  }

  function create_config_map (req, res, next) {
    var msg = {status: 'create or update starting' };
    k8s.readNamespacedConfigMap(req.params.name, selected_namespace).then(function (result) {
      msg.status = "readNamespacedConfigMap result"
      msg.result = k8s_safe.summary_result(result);
      console.log("replace or create", msg);
      var body = result.body;
      if (req.params.field) {
        // one setting only (configmap_guard.require_field_value ran first)
        body.data = body.data || { };
        body.data[req.params.field] = req.field_value;
      } else {
        var dropped = configmap_guard.dropped(body.data, req.configmap.data, configmap_guard.protected_keys( ));
        if (dropped.length) {
          console.log('refused full replace', { name: req.params.name, drops: dropped, keys: Object.keys(req.configmap.data).length });
          return configmap_guard.refuse(res, next, 400, 'this would remove ' + dropped.join(', ') + ' from the site; nothing was changed');
        }
        body.data = req.configmap.data;
      }
      // key names only: the values hold database credentials and API_SECRET
      console.log("before update", { name: req.params.name, field: req.params.field, keys: Object.keys(body.data) });
      k8s.replaceNamespacedConfigMap(body.metadata.name, selected_namespace, body).then(function (result) {
        msg.status = "replaceNamespacedConfigMap result"
        msg.result = k8s_safe.summary_result(result);
        console.log("replace or create", msg);
        res.header('Location', '/environs/' + body.metadata.name);
        res.result = result.body.data;
        next( );
      }).catch(k8s_safe.fail(next));
    }).catch(function (err) {
      console.log('first time creating?', k8s_safe.summary(err));
      k8s.createNamespacedConfigMap(selected_namespace, req.configmap).then(function (result) {
        msg.status = "createNamespacedConfigMap result"
        msg.result = k8s_safe.summary_result(result);
        console.log("replace or create", msg);
        var body = result.body;
        res.header('Location', '/environs/' + body.metadata.name);
        res.result = result.body.data;
        next( );
      }).catch(function (err) {
        console.log('error creating config map', k8s_safe.summary(err));
        next(k8s_safe.error(err));
      });
    });
  }

  function select_data_field (req, res, next) {
    var doc = res.result;
    res.result = doc[req.params.field];
    next( );
  }

  function select_field (req, res, next) {
    var doc = res.result;
    res.result = doc.data[req.params.field];
    next( );
  }

  function select_env (req, res, next) {
    var doc = res.result;
    res.result = doc.data;
    next( );
  }

  function delete_configmap (req, res, next) {
    k8s.deleteNamespacedConfigMap(req.params.name, selected_namespace).then(function (result) {
      res.json(req.params.name);
      res.status(204);
      res.end( );
      next( );
    }).catch(k8s_safe.fail(next));
  }

  server.get('/inspect/:name', fetch_config_map, format_result );

  server.post('/inspect/:name', suggest, suggest_config_map, create_config_map, format_result);

  server.get('/inspect/:name/env/:field', fetch_config_map, select_field, format_result );
  server.get('/inspect/:name/env', fetch_config_map, select_env, format_result );
  server.post('/inspect/:name/env/:field', suggest, configmap_guard.require_field_value, suggest_config_map, create_config_map, select_data_field, format_result );

  server.del('/inspect/:name', delete_configmap);

  server.get('/environs/:name', fetch_config_map, format_multienv_compatible_result, format_result );
  server.post('/environs/:name', suggest, suggest_config_map, create_config_map, format_multienv_compatible_result, format_result);
  server.get('/environs/:name/env/:field', fetch_config_map, select_field, format_result );
  server.get('/environs/:name/env', fetch_config_map, select_env, format_result );
  server.post('/environs/:name/env/:field', suggest, configmap_guard.require_field_value, suggest_config_map, create_config_map, select_data_field, format_result );
  server.del('/environs/:name', delete_configmap);

  return server;
}

module.exports = configure;

if (!module.parent) {
  var port = parseInt(process.env.PORT || '2828')
  var k8s_local = process.env.MULTIENV_K8S_AUTH == 'local';
  var config = {
    MULTIENV_K8S_NAMESPACE: process.env.MULTIENV_K8S_NAMESPACE || 'default'
  };
  var boot = require('bootevent')( );
  boot.acquire(function k8s (ctx, next) {
    var my = this;
    ctx.k8s = require('./lib/k8s')({cluster: !k8s_local});
    ctx.k8s.getAPIResources( ).then(function (res) {
      console.log("CONNECTED", res.body.resources.length > 0);
      next( );
    }).catch(function (err) {
      console.log("FAILURE", k8s_safe.summary(err));
      process.exit(1);
    });
  })
  .boot(function booted (ctx) {
    var server = configure(_.extend(config, { k8s: ctx.k8s }));
    server.listen(port, function ( ) {
      console.log('listening', this.address( ));
    });
  });
}

