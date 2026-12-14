module.exports = {
  apps: [{
    name: 'iter-college-api',
    script: 'server/index.js',
    // One process: Socket.IO (polling transport without sticky sessions) and the
    // in-process caches / session store are per-process, so cluster mode caused
    // "Session ID unknown" errors and inconsistent state between workers.
    instances: 1,
    exec_mode: 'fork',
    env: {
      NODE_ENV: 'production',
      // Honor a PORT set in the operator's shell; default matches prior behavior.
      PORT: process.env.PORT || 5000
    },
    error_file: './logs/pm2-error.log',
    out_file: './logs/pm2-out.log',
    log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    merge_logs: true,
    autorestart: true,
    watch: false,
    max_memory_restart: '1G',
    instance_var: 'INSTANCE_ID'
  }]
};
