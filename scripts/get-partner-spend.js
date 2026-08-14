require('dotenv').config();
const { invoicePool } = require('../db');

async function getPartnerFinanceDetails() {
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
      if (r.status !== 'DSB') return; // Only count disbursed cash
      let m = r.metadata;
      try {
        if (typeof m === 'string') m = JSON.parse(m);
      } catch(e) {}
      
      if (!m || !m.projectName) return;
      
      const rawName = m.projectName.trim();
      if (!rawName) return;
      
      projectSpend[rawName] = (projectSpend[rawName] || 0) + Number(r.amount);
    });

    const output = Object.entries(projectSpend).map(([project, total]) => ({
      Project: project,
      'Total Paid (₹)': total
    })).sort((a, b) => b['Total Paid (₹)'] - a['Total Paid (₹)']);
    
    console.log("\n--- Disbursed Cash by Project/Partner ---");
    console.table(output);
    
  } catch (err) {
    console.error("Database query failed:", err);
  } finally {
    process.exit(0);
  }
}

getPartnerFinanceDetails();
