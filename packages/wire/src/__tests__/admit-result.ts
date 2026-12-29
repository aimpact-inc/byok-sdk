import { ResultContract, ResultSchema, type ResultAdmission } from '../result-schema';

export function admitResult(offer: { readonly contract: string; readonly schema: unknown }, result: unknown): ResultAdmission {
  return new ResultContract(offer.contract, new ResultSchema(offer.schema)).admit(result);
}
