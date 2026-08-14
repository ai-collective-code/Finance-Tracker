require('dotenv').config();
const { invoicePool } = require('../db');

async function deleteRequest() {
  const targetId = 'REQ-0F46F314';
  try {
    // Check if the request exists first
    const check = await invoicePool.query(`SELECT id, amount, purpose FROM requests WHERE id = $1`, [targetId]);
    if (check.rows.length === 0) {
      console.log(`Request with ID '${targetId}' not found.`);
      return;
    }
    
    console.log("Found request:", check.rows[0]);
    
    // Perform deletion
    const res = await invoicePool.query(`DELETE FROM requests WHERE id = $1 RETURNING *`, [targetId]);
    console.log(`Deleted ${res.rowCount} row(s).`);
  } catch (err) {
    console.error("Database deletion failed:", err);
  } finally {
    process.exit(0);
  }
}

deleteRequest();
