require('dotenv').config();
const { invoicePool } = require('../db');

async function getPartnerDetails() {
  try {
    const { rows } = await invoicePool.query(`
      SELECT id, name, code, partner_name, status, created_at
      FROM projects
      ORDER BY created_at DESC
    `);
    
    console.table(rows.map(r => ({
      'Project Code': r.code,
      'Project Name': (r.name || '').substring(0, 30),
      'Partner Name': r.partner_name || 'N/A',
      'Status': r.status
    })));
  } catch (err) {
    console.error("Database query failed:", err);
  } finally {
    process.exit(0);
  }
}

getPartnerDetails();
