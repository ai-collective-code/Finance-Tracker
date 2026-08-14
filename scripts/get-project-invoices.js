require('dotenv').config();
const { invoicePool } = require('../db');

async function getProjectInvoices() {
  try {
    const { rows } = await invoicePool.query(`
      SELECT 
        r.metadata, 
        r.amount,
        r.status 
      FROM requests r
      WHERE r.deleted_at IS NULL
    `);
    
    const projectSpend = {};

    rows.forEach(r => {
      let m = r.metadata;
      try {
        if (typeof m === 'string') m = JSON.parse(m);
      } catch(e) {}
      
      if (!m || !m.projectName) return;
      
      const rawName = m.projectName.trim();
      if (!rawName) return;
      
      if (!projectSpend[rawName]) {
        projectSpend[rawName] = { Disbursed: 0, Pending: 0, Total: 0 };
      }
      
      const amt = Number(r.amount) || 0;
      projectSpend[rawName].Total += amt;
      
      if (r.status === 'DSB') {
        projectSpend[rawName].Disbursed += amt;
      } else if (['PND', 'VRF', 'OWN', 'FIN'].includes(r.status)) {
        projectSpend[rawName].Pending += amt;
      }
    });

    const output = Object.entries(projectSpend).map(([project, totals]) => ({
      Project: project,
      'Pending Invoices (₹)': totals.Pending,
      'Disbursed Invoices (₹)': totals.Disbursed,
      'Total Amount (₹)': totals.Total
    })).sort((a, b) => b['Total Amount (₹)'] - a['Total Amount (₹)']);
    
    console.table(output);
    
  } catch (err) {
    console.error("Database query failed:", err);
  } finally {
    process.exit(0);
  }
}

getProjectInvoices();
