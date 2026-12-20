import type { Request, Response } from 'express';
import { sendSuccess } from '../utils/response.util';
import { AppError } from '../middlewares/error.middleware';
import { abandonPublication, failedPublicationDetail, listFailedPublications, requeueFailedPublications, requeuePublication } from '../services/trace-publication-dlq.service';

const actor = (req: Request) => {
  if (!req.user) throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
  return req.user.walletAddress;
};

export async function listFailedTracePublications(req: Request, res: Response) {
  const take = Number(req.query.take ?? 50);
  const skip = Number(req.query.skip ?? 0);
  sendSuccess(res, await listFailedPublications({ take, skip, failureClass: typeof req.query.failureClass === 'string' ? req.query.failureClass as any : undefined }));
}
export async function getTracePublication(req: Request, res: Response) { sendSuccess(res, await failedPublicationDetail(String(req.params.id))); }
export async function postRequeueTracePublication(req: Request, res: Response) { sendSuccess(res, await requeuePublication(String(req.params.id), actor(req))); }
export async function postBulkRequeueTracePublications(req: Request, res: Response) {
  const body = req.body ?? {};
  const failureClass = typeof body.failureClass === 'string' ? body.failureClass as any : undefined;
  const failedAfter = body.failedAfter ? new Date(body.failedAfter) : undefined;
  if (failedAfter && !Number.isFinite(failedAfter.getTime())) throw new AppError(400, 'VALIDATION_ERROR', 'failedAfter must be a valid date');
  sendSuccess(res, await requeueFailedPublications({ failureClass, lastError: typeof body.lastError === 'string' ? body.lastError : undefined, failedAfter, limit: Number(body.limit ?? 50) }, actor(req)));
}
export async function postAbandonTracePublication(req: Request, res: Response) { sendSuccess(res, await abandonPublication(String(req.params.id), actor(req), String(req.body?.reason ?? ''))); }
