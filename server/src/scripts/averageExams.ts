/* ══════════════════════════════════════════════════════
   Give one student CBT exams at their class average, for
   the current term.

   Dry run (changes nothing):
     npm run average-exams -- WGSKG1013
   Do it:
     npm run average-exams -- WGSKG1013 --apply

   For every subject classmates have sat a CBT exam in
   (and this student hasn't), a submitted exam is made on
   the same paper, with the class's average number of
   correct answers. Their report card exam score is set
   from it, the same way a real CBT exam would.
   ══════════════════════════════════════════════════════ */
import mongoose from 'mongoose';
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
  console.error('Usage: npm run average-exams -- <STUDENT ID> [--apply]');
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
const cls = await SchoolClass.findById(st.class).lean();
const subjects = await Subject.find().lean();
const sname = (id: unknown) =>
  subjects.find((s) => String(s._id) === String(id))?.name ?? '?';

const mates = await ExamAttempt.find({
  term: term._id,
  class: st.class,
  status: 'submitted',
  student: { $ne: st._id },
})
  .sort({ submittedAt: -1 })
  .lean();
const mine = new Set(
  (
    await ExamAttempt.find({ student: st._id, term: term._id })
      .select('subject')
      .lean()
  ).map((a) => String(a.subject)),
);

type Plan = {
  subject: (typeof mates)[number]["subject"];
  template: (typeof mates)[number];
  right: number;
  total: number;
  sat: number;
};
const plans: Plan[] = [];
const bySubject = new Map<string, typeof mates>();
for (const a of mates) {
  const k = String(a.subject);
  bySubject.set(k, [...(bySubject.get(k) ?? []), a]);
}
for (const [k, list] of bySubject) {
  if (mine.has(k)) continue;
  const template = list.find((a) => a.items.length) ?? list[0];
  const total = template.items.length;
  if (!total) continue;
  const ratio =
    list.reduce((p, a) => p + (a.total ? a.score / a.total : 0), 0) /
    list.length;
  plans.push({
    subject: template.subject,
    template,
    right: Math.round(ratio * total),
    total,
    sat: list.length,
  });
}
plans.sort((a, b) => sname(a.subject).localeCompare(sname(b.subject)));

const tl = `${['', '1st', '2nd', '3rd'][term.number]} Term ${
  (term.session as unknown as { name: string }).name
}`;
console.log(`\n${apply ? 'CREATING EXAMS' : 'Dry run — nothing changes'}\n`);
console.log(`${st.name} (${sid}), ${cls?.name}, ${tl}\n`);
if (!plans.length) {
  console.log('No CBT exams to add (none sat by the class yet, or he has them all).');
}
for (const p of plans) {
  const exam = Math.round((p.right / p.total) * MAX.exam);
  console.log(
    `   ${sname(p.subject).padEnd(26)} ${p.right}/${p.total} correct ` +
      `→ exam ${exam}/${MAX.exam}  (average of ${p.sat})`,
  );
}
if (mine.size) {
  console.log(`\nAlready has ${mine.size} CBT exam(s) this term; those are left alone.`);
}

if (!apply) {
  console.log('\nDry run only. Add --apply to create them.');
  await mongoose.disconnect();
  process.exit(0);
}

const res =
  (await TermResult.findOne({ student: st._id, term: term._id })) ??
  new TermResult({ student: st._id, term: term._id, class: st.class });
for (const p of plans) {
  // Spread the right answers evenly through the paper.
  const pick = new Set(
    Array.from({ length: p.right }, (_, i) =>
      Math.floor(((i + 0.5) * p.total) / p.right),
    ),
  );
  const items = p.template.items.map((it, i) => {
    const ok = pick.has(i);
    return {
      question: it.question,
      optionOrder: it.optionOrder,
      answer: ok ? it.correct : (it.correct + 1) % 4,
      correct: it.correct,
      isCorrect: ok,
    };
  });
  const now = new Date();
  await ExamAttempt.create({
    student: st._id,
    term: term._id,
    subject: p.subject,
    class: st.class,
    items,
    status: 'submitted',
    score: p.right,
    total: p.total,
    startedAt: now,
    submittedAt: now,
  });
  const exam = Math.round((p.right / p.total) * MAX.exam);
  const line = res.scores.find((s) => String(s.subject) === String(p.subject));
  if (line) {
    line.exam = exam;
    line.examSource = 'cbt';
  } else {
    res.scores.push({ subject: p.subject, exam, examSource: 'cbt' });
  }
}
await res.save();
console.log(`\nDone. ${plans.length} CBT exam(s) added for ${st.name}.`);
await mongoose.disconnect();
