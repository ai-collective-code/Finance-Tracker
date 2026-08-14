require('dotenv').config();
const { invoicePool } = require('../db');

async function deleteProject() {
  try {
    // Check if the project exists first
    const check = await invoicePool.query(`SELECT id, name, code FROM projects WHERE code = '112'`);
    if (check.rows.length === 0) {
      console.log("Project with code '112' not found.");
      return;
    }
    
    console.log("Found project:", check.rows[0]);
    
    // Perform deletion
    const res = await invoicePool.query(`DELETE FROM projects WHERE code = '112' RETURNING *`);
    console.log(`Deleted ${res.rowCount} row(s).`);
  } catch (err) {
    console.error("Database deletion failed:", err);
  } finally {
    process.exit(0);
  }
}

deleteProject();
