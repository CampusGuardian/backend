import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";

declare global {
  namespace Express {
    interface Request { requestId?: string }
  }
}

const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{8,100}$/;

/** Establish a bounded correlation ID without trusting arbitrary header contents. */
export const requestContext: RequestHandler = (req, res, next) => {
  const supplied = req.header("x-request-id");
  const requestId = supplied && SAFE_REQUEST_ID.test(supplied)
    ? supplied
    : randomUUID();
  res.setHeader("x-request-id", requestId);
  req.requestId = requestId;
  next();
};
