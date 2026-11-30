import { Router, type Request } from 'express';
import { z } from 'zod';
import {
  ExamAttempt,
  Passport,
  Student,
  TermResult,
} from '../models/index.js';
import {
  formTeacherOf,
  linkedToClass,
  requireAdmin,
  requireStaff,
} from '../middleware/auth.js';
import {
  HttpError,
  bad,
  forbidden,
  notFound,
  oid,
  parse,
  q,
} from '../middleware/http.js';
import { hashPassword } from '../lib/password.js';
import { escapeRegex } from '../lib/text.js';
import { savePassport, sendPassport } from '../lib/passport.js';
import { currentTermOrNull } from '../services/terms.js';

const r = Router();
r.use(requireStaff);

const parent = z
  .object({
    name: z.string().trim().default(''),
    email: z.union([z.literal(''), z.string().trim().email()]).default(''),
    phone: z.string().trim().default(''),
  })
  .partial();

const studentBody = z.object({
  studentId: z.string().trim().min(2).toUpperCase(),
  name: z.string().trim().min(2),
  class: z.string().min(1, 'Choose a class'),
  password: z.string().min(4, 'Password must be at least 4 characters'),
  gender: z.enum(['M', 'F', '']).default(''),
  age: z.number().int().min(1).max(30).nullable().optional(),
  regNo: z.string().trim().default(''),
  parent: parent.optional(),
});

/* List students. Teachers see the classes they're linked
   to; admin sees everyone. */
r.get('/', async (req, res) => {
  const s = req.staff!;
  const filter: Record<string, unknown> = {
    status: q(req, 'status') ?? 'active',
  };
  const cls = q(req, 'class');
  if (cls) {
    if (!linkedToClass(s, cls)) throw forbidden();
    filter.class = oid(cls, 'class');
  } else if (!s.isAdmin) {
    const mine = new Set([
      ...s.formClasses,
      ...s.assignments.map((a) => a.class),
    ]);
    filter.class = { $in: [...mine].map((c) => oid(c)) };
  }
  const search = q(req, 'search');
  if (search) {
    const re = new RegExp(escapeRegex(search), 'i');
    filter.$or = [{ name: re }, { studentId: re }];
  }
  const list = await Student.find(filter)
    .populate('class', 'name')
    .sort({ name: 1 })
    .lean();

  const term = await currentTermOrNull();
  const done = term
    ? await ExamAttempt.aggregate<{ _id: unknown; n: number }>([
        {
          $match: {
            term: term._id,
            status: 'submitted',
            student: { $in: list.map((x) => x._id) },
          },
        },
        { $group: { _id: '$student', n: { $sum: 1 } } },
      ])
    : [];
  const doneMap = new Map(done.map((d) => [String(d._id), d.n]));
  res.json(
    list.map((x) => ({
      ...x,
      examsTaken: doneMap.get(String(x._id)) ?? 0,
    })),
  );
});

/* A clear message when a Student ID is taken, naming
   who has it. That student may be in another class or
   marked graduated/withdrawn, so not in the usual list. */
async function ensureFreeId(studentId: string, except?: unknown) {
  const other = await Student.findOne({
    studentId: studentId.trim().toUpperCase(),
    ...(except ? { _id: { $ne: except } } : {}),
  })
    .populate('class', 'name')
    .lean();
  if (!other) return;
  const cls = (other.class as unknown as { name?: string } | null)
    ?.name;
  const where = [
    cls ? `in ${cls}` : 'with no class',
    other.status !== 'active' ? `marked ${other.status}` : '',
  ]
    .filter(Boolean)
    .join(', ');
  throw new HttpError(
    409,
    `${other.studentId} already belongs to ${other.name} ` +
      `(${where}). Open that student and use Edit to ` +
      `change the password.`,
  );
}

r.post('/', async (req, res) => {
  const b = parse(studentBody, req.body);
  if (!linkedToClass(req.staff!, b.class)) {
    throw forbidden('You can only add students to your own classes');
  }
  await ensureFreeId(b.studentId);
  const st = await Student.create({
    ...b,
    class: oid(b.class, 'class'),
    passwordHash: await hashPassword(b.password),
    registeredBy: req.staff!.id,
  });
  res.status(201).json({ id: st._id });
});

async function loadForEdit(req: Request) {
  const st = await Student.findById(oid(req.params.id as string));
  if (!st) throw notFound('Student');
  if (!formTeacherOf(req.staff!, String(st.class))) {
    throw forbidden('Only the admin or form teacher can change this');
  }
  return st;
}

r.get('/:id', async (req, res) => {
  const st = await Student.findById(oid(req.params.id))
    .populate('class', 'name')
    .lean();
  if (!st) throw notFound('Student');
  const cls = (st.class as unknown as { _id: unknown } | null)?._id;
  if (!linkedToClass(req.staff!, String(cls))) throw forbidden();
  res.json(st);
});

r.patch('/:id', async (req, res) => {
  const st = await loadForEdit(req);
  const b = parse(
    studentBody
      .omit({ password: true })
      .partial()
      .extend({
        status: z.enum(['active', 'graduated', 'withdrawn']).optional(),
      }),
    req.body,
  );
  if (b.class && !formTeacherOf(req.staff!, b.class)) {
    throw forbidden('You cannot move a student to that class');
  }
  if (b.studentId && b.studentId !== st.studentId) {
    await ensureFreeId(b.studentId, st._id);
  }
  if (b.parent) b.parent = { ...st.toObject().parent, ...b.parent };
  const oldClass = String(st.class ?? '');
  st.set({ ...b, ...(b.class ? { class: oid(b.class) } : {}) });
  await st.save();

  // Moved to another class mid-term: file this term's
  // results under the new class too, so the report card,
  // positions and score sheets follow the student. A term
  // that's already published is left as it was.
  if (b.class && b.class !== oldClass) {
    const term = await currentTermOrNull();
    if (term && !term.publishedAt) {
      await TermResult.updateOne(
        { student: st._id, term: term._id },
        { class: st.class },
      );
    }
  }
  res.json({ ok: true });
});

r.post('/:id/password', async (req, res) => {
  const st = await loadForEdit(req);
  const b = parse(z.object({ password: z.string().min(4) }), req.body);
  st.set('passwordHash', await hashPassword(b.password));
  st.set('legacyHash', null);
  await st.save();
  res.json({ ok: true });
});

/* ── Delete (admin only) ── removes the student and
   everything recorded for them: exams, term results
   (every term) and passport photo. Class positions
   recalculate on their own next time a report is opened. */
r.get('/:id/impact', requireAdmin, async (req, res) => {
  const id = oid(req.params.id);
  const [exams, results] = await Promise.all([
    ExamAttempt.countDocuments({ student: id }),
    TermResult.countDocuments({ student: id }),
  ]);
  res.json({ exams, results });
});

r.delete('/:id', requireAdmin, async (req, res) => {
  const id = oid(req.params.id);
  const st = await Student.findById(id).lean();
  if (!st) throw notFound('Student');
  await Promise.all([
    ExamAttempt.deleteMany({ student: id }),
    TermResult.deleteMany({ student: id }),
    Passport.deleteMany({ student: id }),
  ]);
  await Student.deleteOne({ _id: id });
  res.json({ ok: true });
});

r.get('/:id/passport', async (req, res) => {
  await sendPassport(oid(req.params.id), res);
});

r.put('/:id/passport', async (req, res) => {
  const st = await Student.findById(oid(req.params.id)).lean();
  if (!st) throw notFound('Student');
  if (!linkedToClass(req.staff!, String(st.class))) throw forbidden();
  const b = parse(z.object({ image: z.string() }), req.body);
  if (!b.image) throw bad('No image');
  await savePassport(st._id, b.image);
  res.json({ ok: true });
});

export default r;
