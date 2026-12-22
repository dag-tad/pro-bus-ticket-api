import { CreateCancellationPolicyDTO } from './cancellation-policy-tier.dto';

/**
 * F52: a new version of the company's enabled policy. The description is kept unless a new
 * one is sent; `companyId` is ignored (the policy's own company is used).
 */
export class UpdateCancellationPolicyDTO extends CreateCancellationPolicyDTO {}
