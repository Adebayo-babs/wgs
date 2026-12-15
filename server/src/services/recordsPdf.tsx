import {
  Document,
  Image,
  Page,
  StyleSheet,
  Text,
  View,
  renderToBuffer,
} from '@react-pdf/renderer';
import type { Types } from 'mongoose';
import {
  Passport,
  SchoolClass,
  Student,
  Term,
  TermResult,
  getSettings,
} from '../models/index.js';
import { notFound } from '../middleware/http.js';
import { nextTermOf } from './automation.js';
import { longDate } from './results.js';
import { toBuffer } from './reportPdf.js';

const NAVY = '#0b1f3a';
const GOLD = '#c9a84c';
const LINE = '#9aa5b5';
const TL = ['', '1st', '2nd', '3rd'];

const s = StyleSheet.create({
  page: { padding: 20, fontSize: 7, fontFamily: 'Helvetica' },
  head: {
    borderBottomWidth: 2,
    borderBottomColor: GOLD,
    paddingBottom: 4,
    marginBottom: 6,
    alignItems: 'center',
  },
  school: { fontSize: 13, fontFamily: 'Helvetica-Bold', color: NAVY },
  sub: { fontSize: 8, marginTop: 2 },
  bar: {
    backgroundColor: NAVY,
    color: '#fff',
    fontFamily: 'Helvetica-Bold',
    fontSize: 9,
    padding: 3,
    marginBottom: 4,
    textAlign: 'center',
  },
  info: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: 6 },
  infoItem: { marginRight: 14, fontSize: 7.5 },
  b: { fontFamily: 'Helvetica-Bold' },
  table: { borderTopWidth: 0.6, borderLeftWidth: 0.6, borderColor: LINE },
  row: { flexDirection: 'row' },
  cell: {
    borderRightWidth: 0.6,
    borderBottomWidth: 0.6,
    borderColor: LINE,
    padding: 2.5,
    justifyContent: 'center',
  },
  th: { backgroundColor: '#eef1f6', fontFamily: 'Helvetica-Bold' },
  photo: { width: 24, height: 28 },
  foot: {
    position: 'absolute',
    bottom: 10,
    left: 20,
    right: 20,
    fontSize: 6.5,
    color: '#667',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
});

const COLS: [string, number][] = [
  ['S/N', 22],
  ['Photo', 32],
  ['Student ID', 70],
  ['Name', 105],
  ['Reg No', 50],
  ['Age', 26],
  ['Sex', 24],
  ['Present', 38],
  ['Absent', 36],
  ['Adviser', 133],
  ['Form master', 133],
  ['Principal', 133],
];

type Row = {
  studentId: string;
  name: string;
  regNo: string;
  age: number | null;
  gender: string;
  present: number | null;
  absent: number | null;
  adviser: string;
  formMaster: string;
  principal: string;
  photo: Buffer | null;
};

type ClassBlock = { name: string; rows: Row[] };

type Info = {
  school: string;
  address: string;
  session: string;
  term: string;
  termEnded: string;
  nextBegins: string;
  daysOpened: number | null;
};

const EMOJI = /[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu;
const v = (x: unknown) => {
  const t = x == null ? '' : String(x).replace(EMOJI, '').trim();
  return t || '-';
};

function Doc({ info, blocks }: { info: Info; blocks: ClassBlock[] }) {
  const printed = longDate(new Date());
  return (
    <Document title={`School records - ${info.term} Term ${info.session}`}>
      {blocks.map((c) => (
        <Page
          key={c.name}
          size="A4"
          orientation="landscape"
          style={s.page}
          wrap
        >
          <View style={s.head} fixed>
            <Text style={s.school}>{info.school}</Text>
            {info.address ? <Text style={s.sub}>{info.address}</Text> : null}
          </View>
          <Text style={s.bar} fixed>
            {`${c.name.toUpperCase()} - ${info.term.toUpperCase()} TERM, ${info.session}`}
          </Text>
          <View style={s.info}>
            {(
              [
                ['Students', c.rows.length],
                ['Term ended', info.termEnded],
                ['Next term begins', info.nextBegins],
                ['Days opened', info.daysOpened],
              ] as const
            ).map(([k, x]) => (
              <Text key={k} style={s.infoItem}>
                <Text style={s.b}>{k}: </Text>
                {v(x)}
              </Text>
            ))}
          </View>
          <View style={s.table}>
            <View style={[s.row, s.th]} fixed>
              {COLS.map(([h, w]) => (
                <View key={h} style={[s.cell, { width: w }]}>
                  <Text>{h}</Text>
                </View>
              ))}
            </View>
            {c.rows.map((r, i) => {
              const cells = [
                i + 1,
                null,
                r.studentId,
                r.name,
                r.regNo,
                r.age,
                r.gender,
                r.present,
                r.absent,
                r.adviser,
                r.formMaster,
                r.principal,
              ];
              return (
                <View key={r.studentId} style={s.row} wrap={false}>
                  {COLS.map(([h, w], j) => (
                    <View key={h} style={[s.cell, { width: w }]}>
                      {j === 1 ? (
                        r.photo ? (
                          <Image
                            style={s.photo}
                            src={{ data: r.photo, format: 'jpg' }}
                          />
                        ) : (
                          <Text>-</Text>
                        )
                      ) : (
                        <Text>{v(cells[j])}</Text>
                      )}
                    </View>
                  ))}
                </View>
              );
            })}
          </View>
          <View style={s.foot} fixed>
            <Text>{`Printed ${printed}`}</Text>
            <Text
              render={({ pageNumber, totalPages }) =>
                `Page ${pageNumber} of ${totalPages}`
              }
            />
          </View>
        </Page>
      ))}
    </Document>
  );
}

/* School records for one term, one page (or more) per
   class, for every active class from `from` to `to` in
   class order. */
export async function recordsPdf(
  termId: Types.ObjectId,
  fromId: Types.ObjectId,
  toId: Types.ObjectId,
) {
  const term = await Term.findById(termId).populate('session').lean();
  if (!term) throw notFound('Term not found');
  const [a, b] = await Promise.all([
    SchoolClass.findById(fromId).lean(),
    SchoolClass.findById(toId).lean(),
  ]);
  if (!a || !b) throw notFound('Class not found');
  const lo = Math.min(a.order, b.order);
  const hi = Math.max(a.order, b.order);
  const classes = await SchoolClass.find({
    active: true,
    order: { $gte: lo, $lte: hi },
  })
    .sort({ order: 1 })
    .lean();

  const settings = await getSettings();
  const daysOpened = term.daysOpened ?? null;
  let nextBegins = term.nextTermBegins || '';
  if (!nextBegins) {
    const nt = await nextTermOf({
      session: (term.session as unknown as { _id: unknown })._id,
      number: term.number,
    });
    if (nt?.startsOn) nextBegins = longDate(nt.startsOn);
  }
  const school = settings.school as unknown as Record<string, string>;
  const info: Info = {
    school: school.name || '',
    address: school.address || '',
    session: (term.session as unknown as { name: string }).name,
    term: TL[term.number],
    termEnded: term.termEnded || '',
    nextBegins,
    daysOpened,
  };

  const blocks: ClassBlock[] = [];
  for (const c of classes) {
    const results = await TermResult.find({ term: termId, class: c._id })
      .select('student daysPresent daysAbsent remarks')
      .lean();
    const byStudent = new Map(results.map((x) => [String(x.student), x]));
    const ids = new Set(results.map((x) => String(x.student)));
    if (term.isCurrent) {
      const current = await Student.find({ class: c._id, status: 'active' })
        .select('_id')
        .lean();
      for (const x of current) ids.add(String(x._id));
    }
    if (!ids.size) continue;
    const students = await Student.find({ _id: { $in: [...ids] } })
      .select('studentId name regNo age gender hasPassport')
      .sort({ name: 1 })
      .lean();
    const photos = await Passport.find({
      student: { $in: students.filter((x) => x.hasPassport).map((x) => x._id) },
    }).lean();
    const photoOf = new Map(
      photos.map((p) => [String(p.student), p.data ? toBuffer(p.data) : null]),
    );
    const rows: Row[] = students.map((st) => {
      const r = byStudent.get(String(st._id));
      const present = r?.daysPresent ?? null;
      const absent =
        r?.daysAbsent ??
        (present != null && daysOpened != null
          ? Math.max(0, daysOpened - present)
          : null);
      return {
        studentId: st.studentId,
        name: st.name,
        regNo: st.regNo ?? '',
        age: st.age ?? null,
        gender: st.gender ?? '',
        present,
        absent,
        adviser: r?.remarks?.adviser ?? '',
        formMaster: r?.remarks?.formMaster ?? '',
        principal: r?.remarks?.principal ?? '',
        photo: photoOf.get(String(st._id)) ?? null,
      };
    });
    blocks.push({ name: c.name, rows });
  }
  if (!blocks.length) throw notFound('No students in those classes');

  const pdf = await renderToBuffer(<Doc info={info} blocks={blocks} />);
  const name =
    `School records - ${info.term} Term ` +
    `${info.session.replace('/', '-')}.pdf`;
  return { pdf, name };
}
