import type { Types } from 'mongoose';
import { SchoolClass, Student, Term, TermResult } from '../models/index.js';
import { notFound } from '../middleware/http.js';
import { buildReport, type ClassResults } from './results.js';
import { reportsPdf } from './reportPdf.js';

const TL = ['', '1st', '2nd', '3rd'];

/* All report cards for one class in one term, in name
   order. Students are those with results filed under the
   class that term, plus (for the current term) everyone
   active in the class now. */
export async function classReportsPdf(
  termId: Types.ObjectId,
  classId: Types.ObjectId,
) {
  const [term, cls] = await Promise.all([
    Term.findById(termId).populate('session').lean(),
    SchoolClass.findById(classId).lean(),
  ]);
  if (!term) throw notFound('Term not found');
  if (!cls) throw notFound('Class not found');

  const ids = new Set(
    (
      await TermResult.find({ term: termId, class: classId })
        .select('student')
        .lean()
    ).map((x) => String(x.student)),
  );
  if (term.isCurrent) {
    const now = await Student.find({ class: classId, status: 'active' })
      .select('_id')
      .lean();
    for (const x of now) ids.add(String(x._id));
  }
  const students = await Student.find({ _id: { $in: [...ids] } })
    .select('_id')
    .sort({ name: 1 })
    .lean();
  if (!students.length) throw notFound(`No students in ${cls.name}`);

  const cache = new Map<string, ClassResults>();
  const reports = [];
  for (const st of students) {
    reports.push(await buildReport(st._id, termId, cache));
  }

  const session = (term.session as unknown as { name: string }).name;
  const label = `${cls.name} - ${TL[term.number]} Term ${session}`;
  const pdf = await reportsPdf(reports, `${label} report cards`);
  return {
    pdf,
    name: `${label.replace('/', '-')} report cards.pdf`,
  };
}
