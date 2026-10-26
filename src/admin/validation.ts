import * as Trails from '@ontrails/core';

const nativeSessionPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const validateNativeSession = (
  nativeSessionId: string
): Trails.Result<void, Trails.ValidationError> =>
  nativeSessionPattern.test(nativeSessionId)
    ? Trails.Result.ok()
    : Trails.Result.err(
        new Trails.ValidationError('Native session ID must be a UUID')
      );

export const normalizeOperatorReference = (
  operatorReference: string
): Trails.Result<string, Trails.ValidationError> => {
  const normalized = operatorReference.trim();
  return normalized.length > 0 && normalized.length <= 256
    ? Trails.Result.ok(normalized)
    : Trails.Result.err(
        new Trails.ValidationError(
          'Operator reference must contain 1-256 characters'
        )
      );
};
