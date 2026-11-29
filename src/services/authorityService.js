import AppError from '../utils/AppError.js';
import * as employeeModel from '../models/employeeModel.js';

// ============================================================
// WHO MAY CHANGE SOMETHING SOMEONE ELSE CREATED
// (announcements, team resources, comments)
//
//   Made by an OWNER      → only owners can change it
//   Made by anyone else   → the person who made it,
//                           anyone above them in the reporting line
//                           (line manager, team supervisor, their managers…),
//                           and owners
//   Never colleagues at the same level.
//
// "Owner" = anyone with the Owner role (Settings → Roles). Owners report to nobody.
// ============================================================

export async function canChangeWorkOf(auth, authorUserId) {
  if (!authorUserId) return Boolean(auth.role?.isOwner);
  if (Number(authorUserId) === Number(auth.userId)) return true;
  if (auth.role?.isOwner) return true;

  const author = await employeeModel.standingOf(auth.orgId, authorUserId);
  if (author.isOwner) return false; // only owners touch an owner's work
  if (!auth.employee || !author.employeeId) return false;

  const bosses = await employeeModel.bossesOf(auth.orgId, author.employeeId);
  return bosses.has(Number(auth.employee.id));
}

// Is this employee record an owner's? (their login has the Owner role in this company)
export async function isOwnerEmployee(orgId, employeeId) {
  const employee = await employeeModel.findById(orgId, employeeId);
  if (!employee?.user_id) return false;
  return (await employeeModel.standingOf(orgId, employee.user_id)).isOwner;
}

// Owners report to nobody: only an owner can change an owner's record (profile, pay, reviews…)
export async function assertCanActOnEmployee(auth, employeeId, what = 'change') {
  if (auth.role?.isOwner) return;
  if (await isOwnerEmployee(auth.orgId, employeeId)) {
    throw new AppError(403, `Only an owner can ${what} an owner`);
  }
}
