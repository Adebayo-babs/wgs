/* ══════════════════════════════════════════════════════
   Fold a duplicate student record into the one to keep.

   Dry run (changes nothing):
     npm run merge-student -- WGS201700020013 WGSKG1013 --average
   Do it:
     npm run merge-student -- WGS201700020013 WGSKG1013 --average --apply

   From the duplicate (first ID), past terms' results and
   CBT exams move to the kept student (second ID) where
   the kept one has nothing for that term. The passport
   photo is copied if the kept one has none. Results the
   duplicate has for the current term are dropped. Then
   the duplicate is deleted.

   --average gives the kept student, for the current term,
   their class's average in every subject the class has
   scores in (Test 1, Test 2 and Exam, rounded). Subjects
   they already have scores in are left alone.
   ══════════════════════════════════════════════════════ */
import mongoose, { Types } from 'mongoose';
import { connectDb } from '../config/db.js';
import {
  ExamAttempt,
  Passport,
  SchoolClass,
  Student,
  Subject,
  Term,
  TermResult,
} from '../models/index.js';

const args = process.argv.slice(2);
const ids = args.filter((a) => /^WGS/i.test(a)).map((a) => a.toUpperCase());
const apply = args.includes('--apply');
const average = args.includes('--average');
if (ids.length !== 2) {
  console.error(
    'Usage: npm run merge-student -- <DUPLICATE ID> <ID TO KEEP> ' +
      '[--average] [--apply]',
  );
  process.exit(1);
}
const [dupId, keepId] = ids;

await connectDb();
const dup = await Student.findOne({ studentId: dupId }).lean();
const keep = await Student.findOne({ studentId: keepId }).lean();
if (!dup || !keep) {
  console.error(`${!dup ? dupId : keepId} not found.`);
  process.exit(1);
}
const cur = await Term.findOne({ isCurrent: true }).populate('session').lean();
const terms = await Term.find().populate('session').lean();
const label = (id: unknown) => {
  const t = terms.find((x) => String(x._id) === String(id));
  if (!t) return '?';
  const s = (t.session as unknown as { name: string }).name;
  return `${['', '1st', '2nd', '3rd'][t.number]} Term ${s}`;
};
const classes = await SchoolClass.find().lean();
const cname = (id: unknown) =>
  classes.find((c) => String(c._id) === String(id))?.name ?? 'no class';
const subjects = await Subject.find().lean();
const sname = (id: unknown) =>
  subjects.find((s) => String(s._id) === String(id))?.name ?? '?';

console.log(`\n${apply ? 'MERGING' : 'Dry run — nothing changes'}\n`);
console.log(`Duplicate: ${dup.name} (${dupId}), ${cname(dup.class)}`);
console.log(`Keep:      ${keep.name} (${keepId}), ${cname(keep.class)}\n`);

/* ── Past results to move ── */
const dupResults = await TermResult.find({ student: dup._id }).lean();
const keepTerms = new Set(
  (await TermResult.find({ student: keep._id }).select('term').lean()).map(
    (r) => String(r.term),
  ),
);
const moves = dupResults.filter(
  (r) =>
    String(r.term) !== String(cur?._id) && !keepTerms.has(String(r.term)),
);
for (const r of moves) {
  console.log(
    `Move:  ${label(r.term)} (${cname(r.class)}), ` +
      `${r.scores.length} subject(s)`,
  );
}
for (const r of dupResults) {
  if (moves.includes(r)) continue;
  console.log(`Drop:  ${label(r.term)} (${cname(r.class)}) on the duplicate`);
}
const dupPhoto = await Passport.findOne({ student: dup._id }).lean();
const keepPhoto = await Passport.exists({ student: keep._id });
if (dupPhoto && !keepPhoto) console.log('Photo: copied to the kept record');

/* ── Class average for the current term ── */
type Line = {
  subject: Types.ObjectId;
  test1: number | null;
  test2: number | null;
  exam: number | null;
  examSource: 'cbt' | 'manual' | null;
};
const avg: Line[] = [];
if (average && cur && keep.class) {
  const mates = await TermResult.find({
    term: cur._id,
    class: keep.class,
    student: { $nin: [keep._id, dup._id] },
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
  for (const [k, a] of acc) {
    avg.push({
      subject: new Types.ObjectId(k),
      test1: mean(a.t1),
      test2: mean(a.t2),
      exam: mean(a.ex),
      examSource: a.ex.length ? 'manual' : null,
    });
  }
  avg.sort((x, y) => sname(x.subject).localeCompare(sname(y.subject)));
  console.log(
    `\n${label(cur._id)}: class average from ${mates.length} ` +
      `classmate(s) in ${cname(keep.class)}`,
  );
  if (!avg.length) console.log('   No scores in that class yet.');
}
const keepCur = cur
  ? await TermResult.findOne({ student: keep._id, term: cur._id })
  : null;
const has = new Set((keepCur?.scores ?? []).map((l) => String(l.subject)));
const add = avg.filter((l) => !has.has(String(l.subject)));
for (const l of avg) {
  const kept = has.has(String(l.subject));
  console.log(
    `   ${sname(l.subject).padEnd(26)} T1 ${l.test1 ?? '-'}  ` +
      `T2 ${l.test2 ?? '-'}  Exam ${l.exam ?? '-'}` +
      (kept ? '  (already has scores, left alone)' : ''),
  );
}
console.log(`\nThen ${dupId} is deleted.`);

if (!apply) {
  console.log('\nDry run only. Add --apply to merge.');
  await mongoose.disconnect();
  process.exit(0);
}

/* ─────────── apply ─────────── */
for (const r of moves) {
  await TermResult.updateOne({ _id: r._id }, { student: keep._id });
  await ExamAttempt.updateMany(
    { student: dup._id, term: r.term },
    { student: keep._id },
  );
}
if (dupPhoto && !keepPhoto) {
  await Passport.create({
    student: keep._id,
    data: dupPhoto.data,
    contentType: dupPhoto.contentType,
  });
  await Student.updateOne({ _id: keep._id }, { hasPassport: true });
}
if (add.length && cur) {
  if (keepCur) {
    keepCur.scores.push(...add);
    await keepCur.save();
  } else {
    await TermResult.create({
      student: keep._id,
      term: cur._id,
      class: keep.class,
      scores: add,
    });
  }
}
await Promise.all([
  TermResult.deleteMany({ student: dup._id }),
  ExamAttempt.deleteMany({ student: dup._id }),
  Passport.deleteMany({ student: dup._id }),
]);
await Student.deleteOne({ _id: dup._id });
console.log(`\nDone. ${keep.name} (${keepId}) is the only record now.`);
await mongoose.disconnect();
