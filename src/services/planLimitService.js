import * as employeeModel from '../models/employeeModel.js';
import * as branchModel from '../models/branchModel.js';
import AppError from '../utils/AppError.js';

// Checks the organisation's plan limits before something is added.
// The limits come from config/plans.js (via req.auth.subscription).
// Plans are the owners' business: only owners are told about plans and upgrading;
// everyone else gets a plain message to ask an owner.
const upgradeError = (auth, ownerMessage, staffMessage) =>
  new AppError(
    403,
    auth.role?.isOwner ? `${ownerMessage} Upgrade in Settings → Plan & billing.` : `${staffMessage} Please ask an owner of the company.`,
    undefined,
    'PLAN_LIMIT'
  );

export async function checkCanAddEmployee(auth) {
  const max = auth.subscription.limits.maxEmployees;
  if (max === null) return;
  const active = await employeeModel.countActive(auth.orgId, { sql: '1=1', params: [] });
  if (active >= max) throw upgradeError(auth, `Your ${auth.subscription.planName} plan allows up to ${max} active employees.`, 'The company has reached the number of employees it can add.');
}

export async function checkCanAddBranch(auth) {
  const max = auth.subscription.limits.maxBranches;
  if (max === null) return;
  const branches = await branchModel.listByOrg(auth.orgId);
  if (branches.length >= max) {
    throw upgradeError(auth, `Your ${auth.subscription.planName} plan allows ${max === 1 ? 'one branch' : `up to ${max} branches`}.`, 'The company has reached the number of branches it can add.');
  }
}

export function checkCanCreateRole(auth) {
  if (!auth.subscription.limits.customRoles) {
    throw upgradeError(
      auth,
      `Custom roles are on the Enterprise plan. Your ${auth.subscription.planName} plan uses the built-in roles (you can still change their scopes).`,
      'New roles can’t be added for this company. You can still change what the built-in roles can see.'
    );
  }
}
