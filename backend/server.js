const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const { initializeDB, getDB, analyzeQuery, refreshDeptSummaryCache } = require('./database');

const app = express();
app.use(cors());
app.use(express.json());

// ─── HELPER ────────────────────────────────────────────────────────────────────
function dbQuery(sql, params = []) {
  const db = getDB();
  try {
    const res = db.exec(sql, params);
    if (!res.length) return [];
    const { columns, values } = res[0];
    return values.map(row => Object.fromEntries(columns.map((c, i) => [c, row[i]])));
  } catch (e) {
    console.error('[SQL ERROR]', e.message, sql);
    throw e;
  }
}

function dbRun(sql, params = []) {
  const db = getDB();
  db.run(sql, params);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  STUDENTS
// ═══════════════════════════════════════════════════════════════════════════════

// GET all students (with partition awareness and optional filters)
app.get('/api/students', (req, res) => {
  const { dept_id, year, status, search, sort = 'name', order = 'ASC', limit = 50, offset = 0 } = req.query;

  let sql = `
    SELECT s.*, d.name as dept_name
    FROM students s
    JOIN departments d ON s.dept_id = d.dept_id
    WHERE 1=1
  `;
  const params = [];

  // Partition pruning: filter by year activates idx_students_year
  if (year) { sql += ` AND s.year_of_admission = ?`; params.push(Number(year)); }
  if (dept_id) { sql += ` AND s.dept_id = ?`; params.push(dept_id); }
  if (status) { sql += ` AND s.status = ?`; params.push(status); }
  if (search) {
    sql += ` AND (s.name LIKE ? OR s.roll_number LIKE ? OR s.email LIKE ?)`;
    const q = `%${search}%`;
    params.push(q, q, q);
  }

  const validSorts = { name: 's.name', cgpa: 's.cgpa', year: 's.year_of_admission', roll: 's.roll_number' };
  sql += ` ORDER BY ${validSorts[sort] || 's.name'} ${order === 'DESC' ? 'DESC' : 'ASC'}`;
  sql += ` LIMIT ? OFFSET ?`;
  params.push(Number(limit), Number(offset));

  // Analyze query plan
  const analysis = analyzeQuery(sql, params);
  const data = dbQuery(sql, params);

  // Count total
  let countSql = `SELECT COUNT(*) as total FROM students s WHERE 1=1`;
  const countParams = [];
  if (year) { countSql += ` AND year_of_admission = ?`; countParams.push(Number(year)); }
  if (dept_id) { countSql += ` AND dept_id = ?`; countParams.push(dept_id); }
  if (status) { countSql += ` AND status = ?`; countParams.push(status); }

  const countRes = dbQuery(countSql, countParams);
  res.json({ data, total: countRes[0]?.total || 0, analysis });
});

// GET single student
app.get('/api/students/:id', (req, res) => {
  const rows = dbQuery(
    `SELECT s.*, d.name as dept_name FROM students s JOIN departments d ON s.dept_id = d.dept_id WHERE s.student_id = ?`,
    [req.params.id]
  );
  if (!rows.length) return res.status(404).json({ error: 'Student not found' });
  res.json(rows[0]);
});

// POST create student
app.post('/api/students', (req, res) => {
  const { roll_number, name, email, phone, dept_id, year_of_admission, current_year, cgpa, status, gender, dob, address } = req.body;
  if (!roll_number || !name || !email || !dept_id || !year_of_admission)
    return res.status(400).json({ error: 'Required fields missing' });

  const id = `stu_${uuidv4().slice(0, 8)}`;
  dbRun(
    `INSERT INTO students VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))`,
    [id, roll_number, name, email, phone, dept_id, year_of_admission, current_year || 1, cgpa || 0, status || 'active', address, gender, dob]
  );
  refreshDeptSummaryCache();
  res.status(201).json({ message: 'Student created', student_id: id });
});

// PUT update student
app.put('/api/students/:id', (req, res) => {
  const { name, email, phone, cgpa, status, current_year, address } = req.body;
  dbRun(
    `UPDATE students SET name=?, email=?, phone=?, cgpa=?, status=?, current_year=?, address=?, updated_at=datetime('now') WHERE student_id=?`,
    [name, email, phone, cgpa, status, current_year, address, req.params.id]
  );
  refreshDeptSummaryCache();
  res.json({ message: 'Updated' });
});

// DELETE student
app.delete('/api/students/:id', (req, res) => {
  dbRun(`DELETE FROM students WHERE student_id = ?`, [req.params.id]);
  refreshDeptSummaryCache();
  res.json({ message: 'Deleted' });
});

// ═══════════════════════════════════════════════════════════════════════════════
//  DEPARTMENTS
// ═══════════════════════════════════════════════════════════════════════════════
app.get('/api/departments', (req, res) => {
  const data = dbQuery(`SELECT d.*, c.total_students, c.active_students, c.avg_cgpa, c.total_courses
    FROM departments d LEFT JOIN dept_summary_cache c ON d.dept_id = c.dept_id`);
  res.json(data);
});

app.post('/api/departments', (req, res) => {
  const { name, head, building } = req.body;
  const id = `dept_${uuidv4().slice(0, 6)}`;
  dbRun(`INSERT INTO departments VALUES (?,?,?,?,datetime('now'))`, [id, name, head, building]);
  res.status(201).json({ message: 'Department created', dept_id: id });
});

// ═══════════════════════════════════════════════════════════════════════════════
//  COURSES
// ═══════════════════════════════════════════════════════════════════════════════
app.get('/api/courses', (req, res) => {
  const data = dbQuery(`SELECT c.*, d.name as dept_name FROM courses c JOIN departments d ON c.dept_id = d.dept_id`);
  res.json(data);
});

app.post('/api/courses', (req, res) => {
  const { code, name, credits, dept_id, semester, type } = req.body;
  const id = `crs_${uuidv4().slice(0, 8)}`;
  dbRun(`INSERT INTO courses VALUES (?,?,?,?,?,?,?)`, [id, code, name, credits, dept_id, semester, type || 'theory']);
  res.status(201).json({ message: 'Course created', course_id: id });
});

// ═══════════════════════════════════════════════════════════════════════════════
//  ENROLLMENTS
// ═══════════════════════════════════════════════════════════════════════════════
app.get('/api/enrollments', (req, res) => {
  const { student_id } = req.query;
  let sql = `
    SELECT e.*, s.name as student_name, s.roll_number, c.name as course_name, c.code as course_code, d.name as dept_name
    FROM enrollments e
    JOIN students s ON e.student_id = s.student_id
    JOIN courses c ON e.course_id = c.course_id
    JOIN departments d ON s.dept_id = d.dept_id
  `;
  const params = [];
  if (student_id) { sql += ' WHERE e.student_id = ?'; params.push(student_id); }
  res.json(dbQuery(sql, params));
});

app.post('/api/enrollments', (req, res) => {
  const { student_id, course_id, semester, academic_year, grade, attendance } = req.body;
  const gradePoints = { 'O': 10, 'A+': 10, 'A': 9, 'B+': 8, 'B': 7, 'C': 6, 'F': 0 };
  const id = uuidv4();
  dbRun(`INSERT INTO enrollments VALUES (?,?,?,?,?,?,?,?)`,
    [id, student_id, course_id, semester, academic_year, grade, gradePoints[grade] || null, attendance || 0]);
  res.status(201).json({ message: 'Enrolled', enrollment_id: id });
});

// ═══════════════════════════════════════════════════════════════════════════════
//  EXAM RESULTS
// ═══════════════════════════════════════════════════════════════════════════════
app.get('/api/results', (req, res) => {
  const { student_id } = req.query;
  let sql = `
    SELECT r.*, s.name as student_name, s.roll_number, c.name as course_name, c.code
    FROM exam_results r
    JOIN students s ON r.student_id = s.student_id
    JOIN courses c ON r.course_id = c.course_id
  `;
  const params = [];
  if (student_id) { sql += ' WHERE r.student_id = ?'; params.push(student_id); }
  sql += ' ORDER BY r.recorded_at DESC';
  res.json(dbQuery(sql, params));
});

app.post('/api/results', (req, res) => {
  const { student_id, course_id, exam_type, marks_obtained, max_marks, academic_year, semester } = req.body;
  const id = uuidv4();
  dbRun(`INSERT INTO exam_results VALUES (?,?,?,?,?,?,?,?,datetime('now'))`,
    [id, student_id, course_id, exam_type, marks_obtained, max_marks || 100, academic_year, semester]);
  res.status(201).json({ message: 'Result recorded', result_id: id });
});

// ═══════════════════════════════════════════════════════════════════════════════
//  ANALYTICS & ADBMS FEATURES
// ═══════════════════════════════════════════════════════════════════════════════

// Dashboard statistics
app.get('/api/analytics/dashboard', (req, res) => {
  const totalStudents = dbQuery(`SELECT COUNT(*) as count FROM students`)[0]?.count || 0;
  const activeStudents = dbQuery(`SELECT COUNT(*) as count FROM students WHERE status='active'`)[0]?.count || 0;
  const avgCGPA = dbQuery(`SELECT ROUND(AVG(cgpa),2) as avg FROM students WHERE status='active'`)[0]?.avg || 0;
  const totalDepts = dbQuery(`SELECT COUNT(*) as count FROM departments`)[0]?.count || 0;
  const totalCourses = dbQuery(`SELECT COUNT(*) as count FROM courses`)[0]?.count || 0;

  const byYear = dbQuery(`
    SELECT year_of_admission, COUNT(*) as count FROM students
    GROUP BY year_of_admission ORDER BY year_of_admission
  `);

  const byDept = dbQuery(`
    SELECT d.name as dept, COUNT(s.student_id) as count, ROUND(AVG(s.cgpa),2) as avg_cgpa
    FROM students s JOIN departments d ON s.dept_id = d.dept_id
    GROUP BY s.dept_id ORDER BY count DESC
  `);

  const topStudents = dbQuery(`
    SELECT s.name, s.roll_number, s.cgpa, d.name as dept
    FROM students s JOIN departments d ON s.dept_id = d.dept_id
    ORDER BY s.cgpa DESC LIMIT 5
  `);

  const cgpaDistribution = dbQuery(`
    SELECT
      CASE
        WHEN cgpa >= 9 THEN '9.0 - 10.0'
        WHEN cgpa >= 8 THEN '8.0 - 8.9'
        WHEN cgpa >= 7 THEN '7.0 - 7.9'
        WHEN cgpa >= 6 THEN '6.0 - 6.9'
        ELSE 'Below 6'
      END as range,
      COUNT(*) as count
    FROM students GROUP BY range ORDER BY range DESC
  `);

  res.json({ totalStudents, activeStudents, avgCGPA, totalDepts, totalCourses, byYear, byDept, topStudents, cgpaDistribution });
});

// ADBMS: Partition statistics
app.get('/api/adbms/partitions', (req, res) => {
  const partitions = [];
  for (const yr of [2021, 2022, 2023, 2024]) {
    const rows = dbQuery(`SELECT COUNT(*) as count, ROUND(AVG(cgpa),2) as avg_cgpa FROM students WHERE year_of_admission = ?`, [yr]);
    const analysis = analyzeQuery(`SELECT * FROM students WHERE year_of_admission = ${yr}`);
    partitions.push({
      partition: `students_partition_${yr}`,
      year: yr,
      rows: rows[0]?.count || 0,
      avg_cgpa: rows[0]?.avg_cgpa || 0,
      index_used: analysis.usesIndex,
      plan: analysis.plan
    });
  }
  res.json(partitions);
});

// ADBMS: Index statistics
app.get('/api/adbms/indexes', (req, res) => {
  const indexes = dbQuery(`SELECT name, tbl_name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite%'`);
  res.json(indexes);
});

// ADBMS: Query plan executor
app.post('/api/adbms/query-plan', (req, res) => {
  const { sql } = req.body;
  if (!sql) return res.status(400).json({ error: 'No SQL provided' });
  // Safety: only allow SELECT
  if (!sql.trim().toUpperCase().startsWith('SELECT'))
    return res.status(400).json({ error: 'Only SELECT queries allowed' });
  try {
    const analysis = analyzeQuery(sql);
    const data = dbQuery(sql);
    res.json({ data: data.slice(0, 100), analysis, rowCount: data.length });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ADBMS: Audit log
app.get('/api/adbms/audit-log', (req, res) => {
  const data = dbQuery(`SELECT * FROM query_audit_log ORDER BY logged_at DESC LIMIT 50`);
  res.json(data);
});

// ADBMS: Materialized view / cache
app.get('/api/adbms/dept-summary-cache', (req, res) => {
  const data = dbQuery(`SELECT c.*, d.name as dept_name FROM dept_summary_cache c JOIN departments d ON c.dept_id = d.dept_id`);
  res.json(data);
});

app.post('/api/adbms/refresh-cache', (req, res) => {
  refreshDeptSummaryCache();
  res.json({ message: 'Materialized view cache refreshed successfully' });
});

// ── START ─────────────────────────────────────────────────────────────────────
const PORT = 3001;
initializeDB().then(() => {
  app.listen(PORT, () => console.log(`[Server] Running at http://localhost:${PORT}`));
}).catch(console.error);
