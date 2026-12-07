import createError, { HttpError } from 'http-errors';
import express, { Request, Response, NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import logger from 'morgan';
import router from './routes/docker.js'
import instanceRouter from './routes/instance.js';

import { identity, requireAdmin } from './middleware/identity.js';

import { startContainerJobs } from "./workers/containerWorker.js";
import { startScalingWorker } from './workers/scalingWorker.js';

import { attachToAllChallengeNetworks } from './services/container.js';

const app = express();

app.use(logger('dev'));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());

app.get('/api/health', (_req: Request, res: Response) => {
  res.sendStatus(200);
});

app.use('/api/docker/me', identity, instanceRouter);
app.use('/api/docker', identity, requireAdmin, router);

// catch 404 and forward to error handler
app.use((req: Request, res: Response, next: NextFunction) => {
  next(createError(404));
});

// error handler
app.use((err: HttpError, req: Request, res: Response, _next: NextFunction) => {
  res.locals.message = err.message;
  res.locals.error = req.app.get('env') === 'development' ? err : {};

  res.status(err.status || 500);
  res.json({
    message: err.message,
    error: req.app.get('env') === 'development' ? err : {},
  });
});

// Background Worker
startScalingWorker();
await attachToAllChallengeNetworks();
await startContainerJobs();

export default app;
