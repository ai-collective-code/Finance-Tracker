require('dotenv').config();
const { invoicePool } = require('../db');

async function getSalaries() {
  try {
    const { rows } = await invoicePool.query(`
      SELECT r.id, r.amount, r.purpose, r.status, r.metadata, u.name as requester 
      FROM requests r 
      LEFT JOIN users u ON u.id = r.requester
      WHERE r.deleted_at IS NULL
      ORDER BY r.ts DESC
    `);
    
    const salaries = rows.filter(r => {
      try {
        const m = typeof r.metadata === 'string' ? JSON.parse(r.metadata) : r.metadata;
        return m && m.type === 'salary';
      } catch(e) {
        return false;
      }
    });
    
    console.table(salaries.map(r => {
      const m = typeof r.metadata === 'string' ? JSON.parse(r.metadata) : r.metadata;
      return { 
        id: r.id, 
        employee: m.employeeName || r.requester || 'Unknown', 
        month: m.month || 'Unknown', 
        amount: r.amount, 
        status: r.status, 
        purpose: (r.purpose || '').substring(0, 30)
      };
    }));
  } catch (err) {
    console.error("Database query failed:", err);
  } finally {
    process.exit(0);
  }
}

getSalaries();
