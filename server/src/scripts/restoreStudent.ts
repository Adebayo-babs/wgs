/* ══════════════════════════════════════════════════════
   Bring back one deleted student from the old sheet.

   Dry run (changes nothing):
     npm run restore-student -- ~/Downloads/WITHGODSCHOOLS.xlsx WGS201700020013
   Do it:
     npm run restore-student -- ~/Downloads/WITHGODSCHOOLS.xlsx WGS201700020013 --apply

   Restores the student (same ID, old password, details,
   passport photo) into the class after their sheet class,
   and their 3rd Term 2025/2026 result: scores, CBT exams,
   traits, attendance and remarks. Add --class "KG 2" to
   choose the class yourself.

   Add --average to also give them, for the current term,
   the class average in every subject their new class has
   scores in (Test 1, Test 2 and Exam, rounded).
   ══════════════════════════════════════════════════════ */
import ExcelJS from 'exceljs';
import mongoose, { Types } from 'mongoose';
import { connectDb } from '../config/db.js';
import {
  AcademicSession,
  ExamAttempt,
  Passport,
  Question,
  SchoolClass,
  Student,
  Subject,
  Term,
  TermResult,
} from '../models/index.js';
import { clean } from '../lib/text.js';
import { MAX } from '../lib/grading.js';

const OLD = '2025/2026';
const SUBJECT_MERGE: Record<string, string> = {
  'Health Habit': 'Health Habits',
  'Civic-Education': 'Civic Education',
};
const LETTER: Record<string, number> = { A: 0, B: 1, C: 2, D: 3 };

const args = process.argv.slice(2);
const file = args.find((a) => a.endsWith('.xlsx'));
const sid = args.find((a) => /^WGS/i.test(a))?.toUpperCase();
const apply = args.includes('--apply');
const ci = args.indexOf('--class');
const classArg = ci >= 0 ? args[ci + 1] : '';
const average = args.includes('--average');
if (!file || !sid) {
  console.error(
    'Usage: npm run restore-student -- <file.xlsx> <STUDENT ID> ' +
      '[--class "KG 2"] [--apply]',
  );
  process.exit(1);
}

type Row = Record<string, unknown>;
function cellValue(v: ExcelJS.CellValue): unknown {
  if (v == null) return null;
  if (v instanceof Date) return v;
  if (typeof v === 'object') {
    if ('result' in v) return (v as { result: unknown }).result ?? null;
    if ('richText' in v) {
      return (v as { richText: { text: string }[] }).richText
        .map((t) => t.text)
        .join('');
    }
    if ('text' in v) return (v as { text: string }).text;
  }
  return v;
}
function readSheet(wb: ExcelJS.Workbook, name: string): Row[] {
  const ws = wb.getWorksheet(name);
  if (!ws) return [];
  const headers: string[] = [];
  ws.getRow(1).eachCell((c, i) => {
    headers[i] = String(cellValue(c.value) ?? '').trim();
  });
  const out: Row[] = [];
  ws.eachRow((row, n) => {
    if (n === 1) return;
    const obj: Row = {};
    headers.forEach((h, i) => {
      if (h) obj[h] = cellValue(row.getCell(i).value);
    });
    out.push(obj);
  });
  return out;
}
const str = (v: unknown) => clean(v instanceof Date ? v.toISOString() : v);
const num = (v: unknown) => {
  const n = parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : null;
};
const key = (s: string) => s.toLowerCase().replace(/\s+/g, '');
const subjName = (v: unknown) => SUBJECT_MERGE[str(v)] ?? str(v);
const mine = (r: Row) => str(r['Student ID']).toUpperCase() === sid;

/* ── Read the sheet ── */
const wb = new ExcelJS.Workbook();
await wb.xlsx.readFile(file);
const row = readSheet(wb, 'Students').find(mine);
if (!row) {
  console.error(`${sid} is not in the Students sheet.`);
  process.exit(1);
}
const scoreRows = readSheet(wb, 'Subjects').filter(mine);
const traitRows = readSheet(wb, 'Traits').filter(mine);
const answerRows = readSheet(wb, 'Answers').filter(mine);
const sheetQ = new Map(
  readSheet(wb, 'Questions').map((q) => [str(q['Question ID']), q]),
);

await connectDb();

if (await Student.exists({ studentId: sid })) {
  console.error(`${sid} is already in the system. Nothing to restore.`);
  process.exit(1);
}
const name = str(row['Name']).replace(/\s+/g, ' ').toUpperCase();
const twin = await Student.findOne({ name }).populate('class', 'name').lean();

/* ── Classes ── */
const classes = await SchoolClass.find().sort({ order: 1 }).lean();
const active = classes.filter((c) => c.active);
const sheetCls = classes.find((c) => key(c.name) === key(str(row['Class'])));
let nowCls = classArg
  ? classes.find((c) => key(c.name) === key(classArg))
  : sheetCls
    ? active[active.findIndex((c) => String(c._id) === String(sheetCls._id)) + 1]
    : undefined;
if (classArg && !nowCls) {
  console.error(`No class called "${classArg}".`);
  process.exit(1);
}
nowCls ??= sheetCls;

/* ── Term ── */
const session = await AcademicSession.findOne({ name: OLD }).lean();
const t3 = session
  ? await Term.findOne({ session: session._id, number: 3 }).lean()
  : null;
if (!t3) {
  console.error(`3rd Term ${OLD} not found.`);
  process.exit(1);
}

/* ── Scores ── */
const subjects = await Subject.find().lean();
const subjId = new Map(subjects.map((s) => [s.name, s._id]));
type Line = {
  subject: Types.ObjectId;
  test1: number | null;
  test2: number | null;
  exam: number | null;
  examSource: 'cbt' | 'manual' | null;
};
const scores: Line[] = [];
const missingSubj = new Set<string>();
for (const r of scoreRows) {
  const n = subjName(r['Subject']);
  const id = subjId.get(n);
  if (!id) {
    if (n) missingSubj.add(n);
    continue;
  }
  if (scores.some((x) => String(x.subject) === String(id))) continue;
  const exam = num(r['Exam']);
  scores.push({
    subject: id,
    test1: num(r['Test1']),
    test2: num(r['Test2']),
    exam,
    examSource: exam == null ? null : 'manual',
  });
}

/* ── CBT answers → exams (latest answer per question) ── */
const latest = new Map<string, { letter: string; at: number }>();
for (const a of answerRows) {
  const qid = str(a['Question ID']);
  const at = new Date(String(a['Timestamp'] ?? 0)).getTime() || 0;
  const prev = latest.get(qid);
  if (!prev || at >= prev.at) {
    latest.set(qid, { letter: str(a['Student Answer']).toUpperCase(), at });
  }
}
const dbQ = new Map(
  (
    await Question.find({ legacyId: { $in: [...latest.keys()] } })
      .select('_id legacyId correct')
      .lean()
  ).map((q) => [q.legacyId!, q]),
);
type Item = {
  question: Types.ObjectId | null;
  answer: number | null;
  correct: number;
  at: number;
};
const bySubject = new Map<string, Item[]>();
for (const [qid, ans] of latest) {
  const q = sheetQ.get(qid);
  const correct = q ? LETTER[str(q['Correct Answer']).toUpperCase()] : undefined;
  const id = q ? subjId.get(subjName(q['Subject'])) : undefined;
  if (correct === undefined || !id) continue;
  const list = bySubject.get(String(id)) ?? [];
  list.push({
    question: dbQ.get(qid)?._id ?? null,
    answer: LETTER[ans.letter] ?? null,
    correct,
    at: ans.at,
  });
  bySubject.set(String(id), list);
}
const attempts: Record<string, unknown>[] = [];
for (const [subj, items] of bySubject) {
  const right = items.filter((i) => i.answer === i.correct).length;
  const exam = Math.round((right / items.length) * MAX.exam);
  const line = scores.find((x) => String(x.subject) === subj);
  if (!line) {
    scores.push({
      subject: new Types.ObjectId(subj),
      test1: null,
      test2: null,
      exam,
      examSource: 'cbt',
    });
  } else if (!(line.examSource === 'manual' && line.exam != null)) {
    line.exam = exam;
    line.examSource = 'cbt';
  }
  if (items.every((i) => i.question)) {
    const last = new Date(Math.max(...items.map((i) => i.at)) || Date.now());
    attempts.push({
      term: t3._id,
      subject: new Types.ObjectId(subj),
      class: sheetCls?._id ?? null,
      items: items.map((i) => ({
        question: i.question,
        optionOrder: [0, 1, 2, 3],
        answer: i.answer,
        correct: i.correct,
        isCorrect: i.answer === i.correct,
      })),
      status: 'submitted',
      score: right,
      total: items.length,
      startedAt: last,
      submittedAt: last,
    });
  }
}

/* ── Traits ── */
const traits: { category: string; trait: string; rating: number }[] = [];
for (const r of traitRows) {
  const cat = str(r['Category']);
  const rating = num(r['Rating']);
  const trait = str(r['Trait']);
  if (!['Affective', 'Psychomotor'].includes(cat) || rating == null) continue;
  if (traits.some((t) => t.category === cat && t.trait === trait)) continue;
  traits.push({
    category: cat,
    trait,
    rating: Math.min(5, Math.max(1, Math.round(rating))),
  });
}

/* ── Passport ── */
const pm = /^data:(image\/\w+);base64,(.+)$/.exec(str(row['Passport']));

/* ── Class average for the current term ── */
const cur = await Term.findOne({ isCurrent: true }).populate('session').lean();
const avgScores: Line[] = [];
let mateCount = 0;
if (average && cur && nowCls) {
  const mates = await TermResult.find({ term: cur._id, class: nowCls._id })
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
    avgScores.push({
      subject: new Types.ObjectId(k),
      test1: mean(a.t1),
      test2: mean(a.t2),
      exam: mean(a.ex),
      examSource: a.ex.length ? 'manual' : null,
    });
  }
  avgScores.sort((x, y) => subjName0(x.subject).localeCompare(subjName0(y.subject)));
  mateCount = mates.length;
}
function subjName0(id: unknown) {
  return subjects.find((s) => String(s._id) === String(id))?.name ?? '?';
}

/* ── Report ── */
const subjName2 = (id: unknown) =>
  subjects.find((s) => String(s._id) === String(id))?.name ?? '?';
console.log(`\n${apply ? 'RESTORING' : 'Dry run — nothing changes'}\n`);
console.log(`Student:   ${name} (${sid})`);
console.log(`Class:     ${sheetCls?.name ?? '?'} last session → now ${nowCls?.name ?? 'no class'}`);
console.log(`Password:  ${row['Password'] ? 'old password kept' : 'none — set one in the app'}`);
console.log(`Photo:     ${pm ? 'yes' : 'none'}`);
console.log(`3rd Term ${OLD}: ${scores.length} subject(s), ${attempts.length} CBT exam(s), ${traits.length} trait(s)`);
for (const s of scores) {
  console.log(
    `   ${subjName2(s.subject).padEnd(26)} T1 ${s.test1 ?? '-'}  T2 ${s.test2 ?? '-'}  Exam ${s.exam ?? '-'}`,
  );
}
if (missingSubj.size) {
  console.log(`   Skipped (subject no longer exists): ${[...missingSubj].join(', ')}`);
}
if (average) {
  const label = cur
    ? `${['', '1st', '2nd', '3rd'][cur.number]} Term ${(cur.session as unknown as { name: string }).name}`
    : 'current term';
  if (!avgScores.length) {
    console.log(`\n${label}: no scores yet in ${nowCls?.name ?? 'that class'} to average.`);
  } else {
    console.log(`\n${label}: class average from ${mateCount} classmate(s) in ${nowCls!.name}`);
    for (const s of avgScores) {
      console.log(
        `   ${subjName0(s.subject).padEnd(26)} T1 ${s.test1 ?? '-'}  T2 ${s.test2 ?? '-'}  Exam ${s.exam ?? '-'}`,
      );
    }
  }
}
if (twin) {
  console.log(
    `\nNote: ${twin.name} already exists as ${twin.studentId}` +
      ` (${(twin.class as unknown as { name?: string })?.name ?? 'no class'}).` +
      ' Restoring would make a second record for the same name.',
  );
}

if (!apply) {
  console.log('\nDry run only. Add --apply to restore.');
  await mongoose.disconnect();
  process.exit(0);
}

const ageMatch = String(row['Age'] ?? '').match(/\d+/);
const g = str(row['Gender']);
const st = await Student.create({
  studentId: sid,
  name,
  regNo: str(row['Reg No']),
  gender: g === 'M' || g === 'F' ? g : '',
  age: ageMatch ? +ageMatch[0] : null,
  class: nowCls?._id ?? null,
  legacyHash: str(row['Password']) || null,
  hasPassport: !!pm,
});
if (pm) {
  await Passport.create({
    student: st._id,
    data: Buffer.from(pm[2], 'base64'),
    contentType: pm[1],
  });
}
if (scores.length || traits.length || row['Days Present'] != null) {
  await TermResult.create({
    student: st._id,
    term: t3._id,
    class: sheetCls?._id ?? null,
    scores,
    traits,
    daysPresent: num(row['Days Present']),
    daysAbsent: num(row['Days Absent']),
    remarks: {
      adviser: str(row['Adviser Report']),
      formMaster: str(row['Form Master Report']),
      principal: str(row['Principal Report']),
    },
  });
}
if (attempts.length) {
  await ExamAttempt.insertMany(attempts.map((a) => ({ ...a, student: st._id })));
}
if (avgScores.length && cur && String(cur._id) !== String(t3._id)) {
  await TermResult.create({
    student: st._id,
    term: cur._id,
    class: nowCls!._id,
    scores: avgScores,
  });
}
console.log(`\nDone. ${name} is back in ${nowCls?.name ?? 'no class'}.`);
await mongoose.disconnect();
