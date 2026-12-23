import { Router, Request, Response } from 'express';

export const createStatusRouter = (isDatabaseReady: () => Promise<boolean>) => {
  const router = Router();

  router.get('/status', async (req: Request, res: Response) => {
    if (await isDatabaseReady()) {
      res.json({ status: 'Server is running' });
    } else {
      res.status(503).json({ status: 'Database is unavailable' });
    }
  });

  return router;
};
