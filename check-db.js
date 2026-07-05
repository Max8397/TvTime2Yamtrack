const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const db = new sqlite3.Database(path.join(__dirname, 'shows.db'), (err) => {
  if (err) {
    console.error(err.message);
    process.exit(1);
  }

  // Get statistics
  db.all('SELECT * FROM shows LIMIT 10', (err, rows) => {
    if (err) {
      console.error(err);
    } else {
      console.log('Recent shows from database:');
      console.log(JSON.stringify(rows, null, 2));
    }

    // Get stats
    db.get('SELECT COUNT(*) as total, SUM(CASE WHEN tmdb_id IS NOT NULL THEN 1 ELSE 0 END) as found, SUM(CASE WHEN is_duplicate = 1 THEN 1 ELSE 0 END) as duplicates FROM shows', (err, row) => {
      if (err) {
        console.error(err);
      } else {
        console.log('\nDatabase Statistics:');
        console.log(`Total shows: ${row.total}`);
        console.log(`Found on TMDB: ${row.found || 0}`);
        console.log(`Duplicates: ${row.duplicates || 0}`);
      }

      db.close();
    });
  });
});
