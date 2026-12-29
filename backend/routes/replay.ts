import express from 'express';
import auth from '../middleware/auth';
import { runReplayDemo } from '../trading/replay/demo';

const router = express.Router();

router.get('/demo', auth, (_req, res) => {
  res.json(runReplayDemo());
});

export default router;
