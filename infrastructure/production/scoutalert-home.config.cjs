const path = require("node:path");

module.exports = {
  apps: [
    {
      name: "scoutalert-discovery",
      cwd: __dirname,
      script: path.join(__dirname, "home-discovery.sh"),
      interpreter: "none",
      exec_mode: "fork",
      instances: 1,
      autorestart: true,
      // The private AWS connections can still be reconnecting when PM2 starts.
      min_uptime: 0,
      restart_delay: 10_000,
      kill_timeout: 75_000,
      merge_logs: true,
      out_file: path.join(__dirname, "logs", "discovery.out.log"),
      error_file: path.join(__dirname, "logs", "discovery.err.log"),
    },
  ],
};
