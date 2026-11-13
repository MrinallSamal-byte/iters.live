const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../middleware/auth');
const { listRecords } = require('../services/firebase-data.service');
const { getPortalSnapshotForUser } = require('../services/soa-data.service');
const { sortTimetable } = require('../utils/date.util');

router.get('/', authMiddleware, async (req, res, next) => {
  try {
    let timetable = [];

    if (req.user.role === 'student') {
      timetable = await listRecords('timetable', {
        filters: [
          { field: 'department', value: req.user.department },
          { field: 'year', value: req.user.year },
          { field: 'section', value: req.user.section }
        ]
      });

      if (timetable.length === 0) {
        const snapshot = await getPortalSnapshotForUser({
          userId: req.user.id,
          registrationNumber: req.user.registration_number
        });
        timetable = snapshot.normalizedData?.timetable || [];
      }
    } else if (req.user.role === 'teacher') {
      timetable = await listRecords('timetable', {
        filters: [{ field: 'teacher_id', value: req.user.id }]
      });
    }

    res.json({ success: true, data: sortTimetable(timetable) });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
