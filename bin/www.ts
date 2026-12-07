#!/usr/bin/env node

/**
 * Module dependencies.
 */

import http from 'http';
import debugLib from 'debug';
import app from '../app.js';
import pool from '../config/db.js';
import { stopContainerJobs } from '../workers/containerWorker.js';
import { stopScalingWorker } from '../workers/scalingWorker.js';
import { attachTerminalServer } from '../services/terminal.js';

const debug = debugLib('auth-backend:server');

/**
 * Get port from environment and store in Express.
 */

const port = normalizePort(process.env.PORT || '3000');
app.set('port', port);

/**
 * Create HTTP server.
 */

const server = http.createServer(app);
attachTerminalServer(server);

/**
 * Listen on provided port, on all network interfaces.
 */

server.listen(port);
server.on('error', onError);
server.on('listening', onListening);

/**
 * Normalize a port into a number or string (named pipe).
 */

function normalizePort(val: string): string | number {
  const parsed = parseInt(val, 10);

  if (isNaN(parsed)) {
    // named pipe
    return val;
  }

  if (parsed >= 0) {
    // port number
    return parsed;
  }

  throw new Error(`Invalid port: ${val}`);
}

/**
 * Event listener for HTTP server "error" event.
 */

function onError(error: NodeJS.ErrnoException): void {
  if (error.syscall !== 'listen') {
    throw error;
  }

  const bind = typeof port === 'string' ? `Pipe ${port}` : `Port ${port}`;

  // handle specific listen errors with friendly messages
  switch (error.code) {
    case 'EACCES':
      console.error(`${bind} requires elevated privileges`);
      process.exit(1);
    case 'EADDRINUSE':
      console.error(`${bind} is already in use`);
      process.exit(1);
    default:
      throw error;
  }
}

/**
 * Event listener for HTTP server "listening" event.
 */

function onListening(): void {
  const addr = server.address();
  const bind = typeof addr === 'string' ? `pipe ${addr}` : `port ${addr?.port}`;
  debug(`Listening on ${bind}`);
}

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down`);

  server.close();
  await Promise.all([stopContainerJobs(), stopScalingWorker()]);
  await pool.end();
  process.exit(0);
}

process.once('SIGTERM', () => void shutdown('SIGTERM')); // docker stop
process.once('SIGINT', () => void shutdown('SIGINT'));
