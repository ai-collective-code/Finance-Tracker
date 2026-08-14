require('dotenv').config();
const { invoicePool } = require('../db');

async function getVendors() {
  try {
    const { rows } = await invoicePool.query(`
      SELECT *
      FROM vendors
      ORDER BY created_at DESC
    `);
    
    console.table(rows.map(r => ({
      ID: (r.id || '').substring(0, 8),
      Name: (r.name || '').substring(0, 30),
      Contact: (r.contact_name || 'N/A').substring(0, 20),
      Phone: r.phone || 'N/A',
      'Bank Account': r.bank_account || 'N/A',
      'IFSC': r.ifsc_code || 'N/A'
    })));
  } catch (err) {
    console.error("Database query failed:", err);
  } finally {
    process.exit(0);
  }
}

getVendors();
