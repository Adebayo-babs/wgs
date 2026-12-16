/* ══════════════════════════════════════════════════════
   Rebuild one student's current-term result at their
   class average.

   Dry run (changes nothing):
     npm run average-student -- WGSKG1013
   Do it:
     npm run average-student -- WGSKG1013 --apply

   Their result for the current term is filed under the
   class they are in now, with the class average in every
   subject classmates have scores in (Test 1, Test 2 and
   Exam, rounded). Where classmates sat a CBT exam, the
   student gets a CBT exam on the same paper with the
   average number of correct answers, and the exam score
   comes from it. Any scores, subjects or CBT exams they
   had this term are replaced. Attendance, traits and
   remarks already typed in are kept.
   ══════════════════════════════════════════════════════ */
import mongoose, { Types } from 'mongoose';
import { connectDb } from '../config/db.js';
import {
  ExamAttempt,
  SchoolClass,
  Student,
  Subject,
  Term,
  TermResult,
} from '../models/index.js';
import { MAX } from '../lib/grading.js';

const args = process.argv.slice(2);
const sid = args.find((a) => /^WGS/i.test(a))?.toUpperCase();
const apply = args.includes('--apply');
if (!sid) {
  console.error('Usage: npm run average-student -- <STUDENT ID> [--apply]');
  process.exit(1);
}

await connectDb();
const st = await Student.findOne({ studentId: sid }).lean();
if (!st?.class) {
  console.error(st ? `${sid} has no class.` : `${sid} not found.`);
  process.exit(1);
}
const term = await Term.findOne({ isCurrent: true }).populate('session').lean();
if (!term) {
  console.error('No current term.');
  process.exit(1);
}
const classes = await SchoolClass.find().lean();
const cname = (id: unknown) =>
  classes.find((c) => String(c._id) === String(id))?.name ?? 'no class';
const subjects = await Subject.find().lean();
const sname = (id: unknown) =>
  subjects.find((s) => String(s._id) === String(id))?.name ?? '?';
const tl = `${['', '1st', '2nd', '3rd'][term.number]} Term ${
  (term.session as unknown as { name: string }).name
}`;

/* ── What they have now ── */
const old = await TermResult.findOne({ student: st._id, term: term._id }).lean();
const oldExams = await ExamAttempt.countDocuments({
  student: st._id,
  term: term._id,
});

/* ── Classmates' scores ── */
const mates = await TermResult.find({
  term: term._id,
  class: st.class,
  student: { $ne: st._id },
})
  .select('scores')
  .lean();
const acc = new Map<string, { t1: number[]; t2: number[]; ex: number[] }>();
for (const m of mates) {
  for (const l of m.scores) {
    const k = String(l.subject);
    const a = acc.get(k) ?? { t1: [], t2: [], ex: [] };
    if (l.test1 != null) a.t1.push(l.test1);
    if (l.test2 != null) a.t2.push(l.test2);
    if (l.exam != null) a.ex.push(l.exam);
    acc.set(k, a);
  }
}
const mean = (x: number[]) =>
  x.length ? Math.round(x.reduce((p, q) => p + q, 0) / x.length) : null;

/* ── Classmates' CBT exams ── */
const attempts = await ExamAttempt.find({
  term: term._id,
  class: st.class,
  status: 'submitted',
  student: { $ne: st._id },
})
  .sort({ submittedAt: -1 })
  .lean();
const cbt = new Map<string, typeof attempts>();
for (const a of attempts) {
  if (!a.items.length) continue;
  const k = String(a.subject);
  cbt.set(k, [...(cbt.get(k) ?? []), a]);
}

type Line = {
  subject: Types.ObjectId;
  test1: number | null;
  test2: number | null;
  exam: number | null;
  examSource: 'cbt' | 'manual' | null;
};
type NewExam = { subject: string; right: number; total: number; from: (typeof attempts)[number] };
const lines: Line[] = [];
const exams: NewExam[] = [];
for (const [k, a] of acc) {
  const list = cbt.get(k);
  let exam = mean(a.ex);
  let source: Line['examSource'] = exam == null ? null : 'manual';
  if (list?.length) {
    const from = list[0];
    const total = from.items.length;
    const ratio =
      list.reduce((p, x) => p + (x.total ? x.score / x.total : 0), 0) /
      list.length;
    const right = Math.round(ratio * total);
    exams.push({ subject: k, right, total, from });
    exam = Math.round((right / total) * MAX.exam);
    source = 'cbt';
  }
  lines.push({
    subject: new Types.ObjectId(k),
    test1: mean(a.t1),
    test2: mean(a.t2),
    exam,
    examSource: source,
  });
}
lines.sort((x, y) => sname(x.subject).localeCompare(sname(y.subject)));

/* ── Report ── */
console.log(`\n${apply ? 'REBUILDING' : 'Dry run — nothing changes'}\n`);
console.log(`${st.name} (${sid}) is in ${cname(st.class)}. ${tl}.`);
console.log(
  old
    ? `Now: result filed under ${cname(old.class)}, ` +
        `${old.scores.length} subject(s), ${oldExams} CBT exam(s) — replaced`
    : `Now: no result this term, ${oldExams} CBT exam(s)`,
);
console.log(
  `\nNew: filed under ${cname(st.class)}, average of ${mates.length} classmate(s)`,
);
if (!lines.length) console.log('   No scores in that class yet.');
for (const l of lines) {
  const e = exams.find((x) => x.subject === String(l.subject));
  console.log(
    `   ${sname(l.subject).padEnd(26)} T1 ${l.test1 ?? '-'}  ` +
      `T2 ${l.test2 ?? '-'}  Exam ${l.exam ?? '-'}` +
      (e ? `  (CBT ${e.right}/${e.total})` : ''),
  );
}

if (!apply) {
  console.log('\nDry run only. Add --apply to rebuild.');
  await mongoose.disconnect();
  process.exit(0);
}

await ExamAttempt.deleteMany({ student: st._id, term: term._id });
await TermResult.deleteMany({ student: st._id, term: term._id });
await TermResult.create({
  student: st._id,
  term: term._id,
  class: st.class,
  scores: lines,
  traits: old?.traits ?? [],
  daysPresent: old?.daysPresent ?? null,
  daysAbsent: old?.daysAbsent ?? null,
  remarks: old?.remarks ?? { adviser: '', formMaster: '', principal: '' },
});
for (const e of exams) {
  const pick = new Set(
    Array.from({ length: e.right }, (_, i) =>
      Math.floor(((i + 0.5) * e.total) / e.right),
    ),
  );
  const now = new Date();
  await ExamAttempt.create({
    student: st._id,
    term: term._id,
    subject: e.from.subject,
    class: st.class,
    items: e.from.items.map((it, i) => ({
      question: it.question,
      optionOrder: it.optionOrder,
      answer: pick.has(i) ? it.correct : (it.correct + 1) % 4,
      correct: it.correct,
      isCorrect: pick.has(i),
    })),
    status: 'submitted',
    score: e.right,
    total: e.total,
    startedAt: now,
    submittedAt: now,
  });
}
console.log(`\nDone. ${st.name} now shows under ${cname(st.class)} for ${tl}.`);
await mongoose.disconnect();
