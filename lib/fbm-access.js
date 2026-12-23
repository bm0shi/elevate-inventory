// FBM access check rules: what each Amazon answer means, and whether FBM may write to the connected account.
//
// The owner has more than one Amazon account (12/23: "its important you are
// looking at the right amazon account"), and the app can hold two sets of
// Amazon logins. So FBM writes only to the seller id he confirmed, and only
// with the logins that were checked against it. Routes: fbm-access.js.

// What Amazon said, short enough to show.
function amazonSays(e) {
  const errs = e && e.response && e.response.data && e.response.data.errors;
  const m = Array.isArray(errs) && errs.length ? errs.map(x => x.message || x.code).filter(Boolean).join('; ') : (e && e.message) || 'unknown error';
  return String(m).slice(0, 300);
}
// A refused call is "no access"; anything else (busy, down) proves nothing.
function judgeError(e, what) {
  const st = e && e.response && e.response.status;
  if (st === 401 || st === 403) return { state: 'no', text: `Amazon refused: ${what} is not allowed with the app's current Amazon login. (${amazonSays(e)})` };
  return { state: 'unknown', text: `Could not tell: ${amazonSays(e)}${st ? ` (Amazon ${st})` : ''}. Try again in a few minutes.` };
}
// The answer to a test listing (mode=VALIDATION_PREVIEW: checked, not saved).
// INVALID still proves the permission: Amazon read it and commented on it.
function judgePreview(r) {
  const errs = ((r && r.issues) || []).filter(i => i.severity === 'ERROR').map(i => i.message).filter(Boolean);
  if (r && r.status === 'VALID') return { state: 'ok', text: 'Amazon accepted the test listing. Nothing was published.' };
  if (r && r.status === 'INVALID') return { state: 'warn', text: 'The app may create listings, but Amazon wants something fixed on this product: ' + (errs.join('; ') || 'no reason given').slice(0, 400) + '. Nothing was published.' };
  return { state: 'unknown', text: `Amazon gave an answer the test did not expect (${(r && r.status) || 'no status'}).` };
}
// account: what the owner confirmed. check: the last check. fp: fingerprint of the logins in use now.
function lockState(account, check, fp) {
  if (!account || !account.sellerId) return { state: 'unconfirmed', text: 'No account confirmed yet. FBM can’t create listings or change stock.' };
  if (check && check.verified && check.fp === fp && check.sellerId !== account.sellerId)
    return { state: 'wrong', text: `The app is connected to ${check.sellerId}, not the account you confirmed (${account.sellerId}). FBM is blocked.` };
  if (!fp || account.fp !== fp) return { state: 'changed', text: 'The app’s Amazon login changed since you confirmed the account. FBM is blocked until you run the check again.' };
  return { state: 'locked', text: `FBM works only with ${account.storeName ? account.storeName + ' · ' : ''}${account.sellerId}.` };
}
// After a check: the same seller id with new logins keeps the lock; another id never does.
function accountAfterCheck(account, check) {
  if (!account || !check.verified || check.sellerId !== account.sellerId) return account || null;
  return { ...account, fp: check.fp, storeName: check.storeName || account.storeName || null };
}
module.exports = { amazonSays, judgeError, judgePreview, lockState, accountAfterCheck };
