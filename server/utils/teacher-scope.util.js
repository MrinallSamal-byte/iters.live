/**
 * Teachers manage students in their own department only; admins manage anyone.
 * Nothing used to enforce this: a CSE teacher could mark attendance, upload, edit
 * or delete marks for ECE students, and list another department's at-risk
 * students with names and registration numbers.
 *
 * @returns {{status: number, message: string}|null} null when allowed
 */
function scopeViolation(user, department) {
  if (!user) return { status: 403, message: 'Access denied' };
  if (user.role === 'admin') return null;
  if (user.role !== 'teacher') return { status: 403, message: 'Access denied' };

  if (!user.department) {
    return {
      status: 403,
      message: 'Your account has no department yet. Ask an administrator to set it before managing student records.'
    };
  }
  if (String(department ?? '') !== String(user.department)) {
    return { status: 403, message: 'You can only manage students in your own department' };
  }
  return null;
}

module.exports = { scopeViolation };
