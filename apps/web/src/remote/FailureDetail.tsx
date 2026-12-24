import React from "react";
import type { ReadFailure } from "./client.ts";
import { failureCode, failureExplanation } from "./failure.ts";

export function FailureDetail({ error }: { error: ReadFailure }) {
  const code = failureCode(error);
  return (
    <>
      <p>{failureExplanation(error)}</p>
      {code && (
        <p className="small muted">
          Error code: <code>{code}</code>
        </p>
      )}
    </>
  );
}
