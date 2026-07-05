const fs = require('fs');
const path = require('path');
const https = require('https');
const sqlite3 = require('sqlite3').verbose();

// ============================================================================
// CONFIGURATION - EDIT HERE
// ============================================================================
const TMDB_API_KEY = 'YOUR_TMDB_API_KEY_HERE'; // Set your TMDB API key here
const TMDB_BASE_URL = 'https://api.themoviedb.org/3';
const TMDB_IMAGE_BASE_URL = 'https://image.tmdb.org/t/p/w500';
const CSV_SPLIT_SIZE_BYTES = 2 * 1024 * 1024; // 2 Mo

// Status mapping from TV Time to Yamtrack
const statusMapping = {
  'up_to_date': 'Completed',
  'watch_later': 'Planning',
  'not_started_yet': 'Planning',
  'continuing': 'In progress',
  'stopped': 'Dropped'
};

// CSV headers
const headers = [
  'media_id',
  'source',
  'media_type',
  'title',
  'image',
  'season_number',
  'episode_number',
  'score',
  'status',
  'notes',
  'start_date',
  'end_date',
  'progress'
];

let db;
const dbPath = path.join(__dirname, 'shows.db');

function normalizeTitle(title) {
  return String(title || '')
    .normalize('NFKC')
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function initializeDatabase() {
  return new Promise((resolve, reject) => {
    db = new sqlite3.Database(dbPath, (err) => {
      if (err) return reject(err);
      
      // Shows table
      db.run(`
        CREATE TABLE IF NOT EXISTS shows (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          original_title TEXT NOT NULL,
          normalized_title TEXT,
          tmdb_id INTEGER,
          tmdb_title TEXT,
          poster_url TEXT,
          status TEXT,
          created_at TEXT,
          is_duplicate INTEGER DEFAULT 0,
          is_movie INTEGER DEFAULT 0,
          created_date TEXT DEFAULT CURRENT_TIMESTAMP
        )
      `, (err) => {
        if (err) return reject(err);
        
        // Seasons table
        db.run(`
          CREATE TABLE IF NOT EXISTS seasons (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            show_id INTEGER NOT NULL,
            season_number INTEGER NOT NULL,
            tmdb_id INTEGER,
            start_date TEXT,
            end_date TEXT,
            status TEXT,
            FOREIGN KEY(show_id) REFERENCES shows(id)
          )
        `, (err) => {
          if (err) return reject(err);
          
          // Episodes table
          db.run(`
            CREATE TABLE IF NOT EXISTS episodes (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              season_id INTEGER NOT NULL,
              episode_number INTEGER NOT NULL,
              tmdb_id INTEGER,
              watched_at TEXT,
              status TEXT,
              FOREIGN KEY(season_id) REFERENCES seasons(id)
            )
          `, (err) => {
            if (err) return reject(err);
            db.all(`PRAGMA table_info(shows)`, (schemaErr, columns) => {
              if (schemaErr) return reject(schemaErr);

              const hasNormalizedTitle = (columns || []).some(col => col.name === 'normalized_title');

              const continueWithIndexes = () => {
                db.run(`CREATE INDEX IF NOT EXISTS idx_shows_normalized_title_movie ON shows(normalized_title, is_movie)`, (idxErr1) => {
                  if (idxErr1) return reject(idxErr1);
                  db.run(`CREATE INDEX IF NOT EXISTS idx_shows_tmdb_id_movie ON shows(tmdb_id, is_movie)`, (idxErr2) => {
                    if (idxErr2) return reject(idxErr2);
                    db.run(`CREATE INDEX IF NOT EXISTS idx_seasons_show_number ON seasons(show_id, season_number)`, (idxErr3) => {
                      if (idxErr3) return reject(idxErr3);
                      db.run(`CREATE INDEX IF NOT EXISTS idx_episodes_season_number ON episodes(season_id, episode_number)`, (idxErr4) => {
                        if (idxErr4) return reject(idxErr4);
                        resolve();
                      });
                    });
                  });
                });
              };

              const backfillNormalizedTitles = () => {
                db.all(`SELECT id, original_title FROM shows WHERE normalized_title IS NULL OR normalized_title = ''`, (loadErr, rows) => {
                  if (loadErr) return reject(loadErr);
                  if (!rows || rows.length === 0) return continueWithIndexes();

                  const stmt = db.prepare(`UPDATE shows SET normalized_title = ? WHERE id = ?`, (prepareErr) => {
                    if (prepareErr) return reject(prepareErr);

                    const runUpdates = (index) => {
                      if (index >= rows.length) {
                        stmt.finalize((finalizeErr) => {
                          if (finalizeErr) return reject(finalizeErr);
                          continueWithIndexes();
                        });
                        return;
                      }

                      const row = rows[index];
                      stmt.run([normalizeTitle(row.original_title), row.id], (updateErr) => {
                        if (updateErr) return reject(updateErr);
                        runUpdates(index + 1);
                      });
                    };

                    runUpdates(0);
                  });
                });
              };

              if (hasNormalizedTitle) {
                backfillNormalizedTitles();
              } else {
                db.run(`ALTER TABLE shows ADD COLUMN normalized_title TEXT`, (alterErr) => {
                  if (alterErr) return reject(alterErr);
                  backfillNormalizedTitles();
                });
              }
            });
          });
        });
      });
    });
  });
}

function saveShowToDb(originalTitle, tmdbId, tmdbTitle, posterUrl, status, createdAt, isDuplicate = 0, isMovie = 0) {
  return new Promise((resolve, reject) => {
    const normalizedTitle = normalizeTitle(originalTitle);
    db.run(
      `INSERT INTO shows (original_title, normalized_title, tmdb_id, tmdb_title, poster_url, status, created_at, is_duplicate, is_movie)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [originalTitle, normalizedTitle, tmdbId, tmdbTitle, posterUrl, status, createdAt, isDuplicate, isMovie],
      function(err) {
        if (err) return reject(err);
        resolve(this.lastID);
      }
    );
  });
}

function getShowsByTmdbId(tmdbId) {
  return new Promise((resolve, reject) => {
    if (!tmdbId) {
      return resolve([]);
    }
    db.all(
      `SELECT * FROM shows WHERE tmdb_id = ? AND is_movie = 0`,
      [tmdbId],
      (err, rows) => {
        if (err) return reject(err);
        resolve(rows || []);
      }
    );
  });
}

function getShowByOriginalTitle(originalTitle) {
  return new Promise((resolve, reject) => {
    const normalizedTitle = normalizeTitle(originalTitle);
    db.get(
      `SELECT *
       FROM shows
       WHERE normalized_title = ? AND COALESCE(is_movie, 0) = 0
       ORDER BY CASE WHEN tmdb_id IS NULL THEN 1 ELSE 0 END, id DESC
       LIMIT 1`,
      [normalizedTitle],
      (err, row) => {
        if (err)
          return reject(err);
        resolve(row || null);
      }
    );
  });
}

function getMovieByOriginalTitle(originalTitle) {
  return new Promise((resolve, reject) => {
    const normalizedTitle = normalizeTitle(originalTitle);
    db.get(
      `SELECT *
       FROM shows
       WHERE normalized_title = ? AND COALESCE(is_movie, 0) = 1
       ORDER BY CASE WHEN tmdb_id IS NULL THEN 1 ELSE 0 END, id DESC
       LIMIT 1`,
      [normalizedTitle],
      (err, row) => {
        if (err) return reject(err);
        resolve(row || null);
      }
    );
  });
}

function getOrCreateShowInDb(originalTitle, tmdbId, tmdbTitle, posterUrl, status, createdAt, isMovie = 0) {
  return new Promise((resolve, reject) => {
    const normalizedTitle = normalizeTitle(originalTitle);

    const updateExistingRow = (rowId) => {
      db.run(
        `UPDATE shows
         SET original_title = ?,
             normalized_title = ?,
             tmdb_id = COALESCE(?, tmdb_id),
             tmdb_title = ?,
             poster_url = ?,
             status = ?,
             created_at = ?
         WHERE id = ?`,
        [originalTitle, normalizedTitle, tmdbId, tmdbTitle, posterUrl, status, createdAt, rowId],
        function(err) {
          if (err) return reject(err);
          resolve({ id: rowId, isNew: false, updated: true });
        }
      );
    };

    const createRow = () => {
      db.run(
        `INSERT INTO shows (original_title, normalized_title, tmdb_id, tmdb_title, poster_url, status, created_at, is_movie)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [originalTitle, normalizedTitle, tmdbId, tmdbTitle, posterUrl, status, createdAt, isMovie],
        function(err) {
          if (err) return reject(err);
          resolve({ id: this.lastID, isNew: true, updated: false });
        }
      );
    };

    const findByTitle = () => {
      db.get(
        `SELECT id FROM shows
         WHERE normalized_title = ? AND COALESCE(is_movie, 0) = ?
         ORDER BY CASE WHEN tmdb_id IS NULL THEN 1 ELSE 0 END, id DESC
         LIMIT 1`,
        [normalizedTitle, isMovie],
        (titleErr, titleRow) => {
          if (titleErr) return reject(titleErr);
          if (titleRow) return updateExistingRow(titleRow.id);
          createRow();
        }
      );
    };

    if (tmdbId) {
      db.get(
        `SELECT id FROM shows WHERE tmdb_id = ? AND COALESCE(is_movie, 0) = ?`,
        [tmdbId, isMovie],
        (err, row) => {
          if (err) return reject(err);
          if (row) return updateExistingRow(row.id);
          findByTitle();
        }
      );
    } else {
      findByTitle();
    }
  });
}

function runDb(query, params = []) {
  return new Promise((resolve, reject) => {
    db.run(query, params, function(err) {
      if (err) return reject(err);
      resolve(this);
    });
  });
}

function allDb(query, params = []) {
  return new Promise((resolve, reject) => {
    db.all(query, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows || []);
    });
  });
}

async function cleanupMovieDuplicatesInDb() {
  const movieRows = await allDb(
    `SELECT id, original_title, normalized_title, tmdb_id, tmdb_title, poster_url, status, created_at
     FROM shows
     WHERE COALESCE(is_movie, 0) = 1
     ORDER BY id DESC`
  );

  if (movieRows.length === 0) {
    console.log('Movie dedupe: no movie rows found');
    return { merged: 0, deleted: 0 };
  }

  const keyToRows = new Map();
  for (const row of movieRows) {
    const key = row.tmdb_id ? `tmdb:${row.tmdb_id}` : `title:${row.normalized_title || normalizeTitle(row.original_title)}`;
    if (!keyToRows.has(key)) {
      keyToRows.set(key, []);
    }
    keyToRows.get(key).push(row);
  }

  let mergedCount = 0;
  let deletedCount = 0;

  for (const rows of keyToRows.values()) {
    if (rows.length <= 1) {
      continue;
    }

    const scoreRow = (row) => {
      let score = 0;
      if (row.tmdb_id) score += 100;
      if (row.tmdb_title) score += 10;
      if (row.poster_url) score += 5;
      if (row.created_at) score += 1;
      return score;
    };

    const sorted = [...rows].sort((a, b) => {
      const scoreDiff = scoreRow(b) - scoreRow(a);
      if (scoreDiff !== 0) return scoreDiff;
      return b.id - a.id;
    });

    const keep = sorted[0];
    const duplicates = sorted.slice(1);

    let mergedOriginalTitle = keep.original_title;
    let mergedNormalizedTitle = keep.normalized_title;
    let mergedTmdbId = keep.tmdb_id;
    let mergedTmdbTitle = keep.tmdb_title;
    let mergedPosterUrl = keep.poster_url;
    let mergedStatus = keep.status;
    let mergedCreatedAt = keep.created_at;

    for (const duplicate of duplicates) {
      if (!mergedOriginalTitle && duplicate.original_title) mergedOriginalTitle = duplicate.original_title;
      if (!mergedNormalizedTitle && duplicate.normalized_title) mergedNormalizedTitle = duplicate.normalized_title;
      if (!mergedTmdbId && duplicate.tmdb_id) mergedTmdbId = duplicate.tmdb_id;
      if (!mergedTmdbTitle && duplicate.tmdb_title) mergedTmdbTitle = duplicate.tmdb_title;
      if (!mergedPosterUrl && duplicate.poster_url) mergedPosterUrl = duplicate.poster_url;
      if (!mergedStatus && duplicate.status) mergedStatus = duplicate.status;
      if (!mergedCreatedAt && duplicate.created_at) mergedCreatedAt = duplicate.created_at;
    }

    await runDb(
      `UPDATE shows
       SET original_title = ?,
           normalized_title = ?,
           tmdb_id = ?,
           tmdb_title = ?,
           poster_url = ?,
           status = ?,
           created_at = ?
       WHERE id = ?`,
      [
        mergedOriginalTitle,
        mergedNormalizedTitle || normalizeTitle(mergedOriginalTitle),
        mergedTmdbId,
        mergedTmdbTitle,
        mergedPosterUrl,
        mergedStatus,
        mergedCreatedAt,
        keep.id
      ]
    );

    for (const duplicate of duplicates) {
      await runDb(`DELETE FROM shows WHERE id = ?`, [duplicate.id]);
      deletedCount += 1;
    }

    mergedCount += 1;
  }

  console.log(`Movie dedupe: merged ${mergedCount} group(s), deleted ${deletedCount} duplicate row(s)`);
  return { merged: mergedCount, deleted: deletedCount };
}

function getSeasonsByShowId(showId) {
  return new Promise((resolve, reject) => {
    db.all(
      `SELECT * FROM seasons WHERE show_id = ?`,
      [showId],
      (err, rows) => {
        if (err) return reject(err);
        resolve(rows || []);
      }
    );
  });
}

function getSeasonByShowIdAndNumber(showId, seasonNumber) {
  return new Promise((resolve, reject) => {
    db.get(
      `SELECT * FROM seasons WHERE show_id = ? AND season_number = ?`,
      [showId, seasonNumber],
      (err, row) => {
        if (err) return reject(err);
        resolve(row || null);
      }
    );
  });
}

function getEpisodesBySeasonId(seasonId) {
  return new Promise((resolve, reject) => {
    db.all(
      `SELECT * FROM episodes WHERE season_id = ?`,
      [seasonId],
      (err, rows) => {
        if (err) return reject(err);
        resolve(rows || []);
      }
    );
  });
}

function getEpisodeBySeasonIdAndNumber(seasonId, episodeNumber) {
  return new Promise((resolve, reject) => {
    db.get(
      `SELECT * FROM episodes WHERE season_id = ? AND episode_number = ?`,
      [seasonId, episodeNumber],
      (err, row) => {
        if (err) return reject(err);
        resolve(row || null);
      }
    );
  });
}

function saveSeasonToDb(showId, seasonNumber, tmdbId, startDate, endDate, status) {
  return new Promise((resolve, reject) => {
    db.run(
      `INSERT INTO seasons (show_id, season_number, tmdb_id, start_date, end_date, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [showId, seasonNumber, tmdbId, startDate, endDate, status],
      function(err) {
        if (err) return reject(err);
        resolve(this.lastID);
      }
    );
  });
}

function saveEpisodeToDb(seasonId, episodeNumber, tmdbId, watchedAt, status) {
  return new Promise((resolve, reject) => {
    db.run(
      `INSERT INTO episodes (season_id, episode_number, tmdb_id, watched_at, status)
       VALUES (?, ?, ?, ?, ?)`,
      [seasonId, episodeNumber, tmdbId, watchedAt, status],
      function(err) {
        if (err) return reject(err);
        resolve(this.lastID);
      }
    );
  });
}

function updateSeasonFieldsInDb(seasonId, tmdbId, startDate, endDate, status) {
  return new Promise((resolve, reject) => {
    db.run(
      `UPDATE seasons
       SET tmdb_id = CASE WHEN ? IS NOT NULL THEN ? ELSE tmdb_id END,
           start_date = COALESCE(start_date, ?),
           end_date = COALESCE(end_date, ?),
           status = COALESCE(status, ?)
       WHERE id = ?`,
      [tmdbId, tmdbId, startDate, endDate, status, seasonId],
      function(err) {
        if (err) return reject(err);
        resolve();
      }
    );
  });
}

async function getOrCreateSeasonInDb(showId, seasonNumber, tmdbId, startDate, endDate, status) {
  const existingSeason = await getSeasonByShowIdAndNumber(showId, seasonNumber);
  if (existingSeason) {
    await updateSeasonFieldsInDb(existingSeason.id, tmdbId, startDate, endDate, status);
    return { id: existingSeason.id, isNew: false };
  }

  const newSeasonId = await saveSeasonToDb(showId, seasonNumber, tmdbId, startDate, endDate, status);
  return { id: newSeasonId, isNew: true };
}

function updateEpisodeFieldsInDb(episodeId, tmdbId, watchedAt, status) {
  return new Promise((resolve, reject) => {
    db.run(
      `UPDATE episodes
       SET tmdb_id = CASE WHEN ? IS NOT NULL THEN ? ELSE tmdb_id END,
           watched_at = COALESCE(watched_at, ?),
           status = COALESCE(status, ?)
       WHERE id = ?`,
      [tmdbId, tmdbId, watchedAt, status, episodeId],
      function(err) {
        if (err) return reject(err);
        resolve();
      }
    );
  });
}

async function getOrCreateEpisodeInDb(seasonId, episodeNumber, tmdbId, watchedAt, status) {
  const existingEpisode = await getEpisodeBySeasonIdAndNumber(seasonId, episodeNumber);
  if (existingEpisode) {
    await updateEpisodeFieldsInDb(existingEpisode.id, tmdbId, watchedAt, status);
    return { id: existingEpisode.id, isNew: false };
  }

  const newEpisodeId = await saveEpisodeToDb(seasonId, episodeNumber, tmdbId, watchedAt, status);
  return { id: newEpisodeId, isNew: true };
}

function closeDatabase() {
  return new Promise((resolve, reject) => {
    if (db) {
      db.close((err) => {
        if (err) return reject(err);
        resolve();
      });
    } else {
      resolve();
    }
  });
}

function escapeCsvField(field) {
  if (field === null || field === undefined) {
    return '';
  }
  return String(field);
}

function serializeCsvField(field) {
  const rawValue = field === null || field === undefined ? '' : String(field);
  return `"${rawValue.replace(/"/g, '""')}"`;
}

function serializeCsvRow(row) {
  return row.map(value => serializeCsvField(value)).join(',');
}

function makeHttpRequest(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode === 200) {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(new Error(`Failed to parse JSON: ${e.message}`));
          }
        } else {
          reject(new Error(`HTTP ${res.statusCode}`));
        }
      });
    }).on('error', reject);
  });
}

function removeYearFromTitle(title) {
  return title.replace(/\s*\([0-9]{4}\)\s*$/g, '').trim();
}

function hasYearSuffix(title) {
  return /\([0-9]{4}\)\s*$/.test(String(title || ''));
}

function pushErrorRow(errorRows, rowObj, reason) {
  const reasonLabel = reason || 'Unknown error';
  const rowWithReason = {
    ...rowObj,
    notes: rowObj.notes ? `${rowObj.notes} | ${reasonLabel}` : reasonLabel
  };

  console.warn(`⚠️  Error row (${rowObj.media_type} - "${rowObj.title}"): ${reasonLabel}`);
  errorRows.push(headers.map(header => escapeCsvField(rowWithReason[header])));
}

function splitRowsBySize(rows, maxBytes) {
  if (!rows || rows.length === 0) {
    return [];
  }

  const chunks = [];
  const header = rows[0];
  const headerLine = serializeCsvRow(header);
  const headerBytes = Buffer.byteLength(`${headerLine}\n`, 'utf8');

  let currentChunk = [header];
  let currentBytes = headerBytes;

  for (let i = 1; i < rows.length; i += 1) {
    const line = serializeCsvRow(rows[i]);
    const lineBytes = Buffer.byteLength(`${line}\n`, 'utf8');

    if (currentChunk.length > 1 && currentBytes + lineBytes > maxBytes) {
      chunks.push(currentChunk);
      currentChunk = [header];
      currentBytes = headerBytes;
    }

    currentChunk.push(rows[i]);
    currentBytes += lineBytes;
  }

  if (currentChunk.length > 1 || chunks.length === 0) {
    chunks.push(currentChunk);
  }

  return chunks;
}

function cleanupPreviousCsvOutputs() {
  const fileNamePattern = /^yamtrack(?:_planning|_error)?(?:_part\d+)?\.csv$/i;
  const files = fs.readdirSync(__dirname).filter(name => fileNamePattern.test(name));

  let removed = 0;
  for (const fileName of files) {
    const filePath = path.join(__dirname, fileName);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      removed += 1;
    }
  }

  console.log(`CSV cleanup: removed ${removed} file(s) from previous run`);
}

function writeCsvWithSplit(basePath, rows, maxBytes = CSV_SPLIT_SIZE_BYTES) {
  const chunks = splitRowsBySize(rows, maxBytes);
  if (chunks.length === 0) {
    return [];
  }

  const parsed = path.parse(basePath);
  const writtenPaths = [];

  if (chunks.length === 1) {
    const content = chunks[0].map(row => serializeCsvRow(row)).join('\n');
    fs.writeFileSync(basePath, content, 'utf-8');
    writtenPaths.push(basePath);
    return writtenPaths;
  }

  for (let i = 0; i < chunks.length; i += 1) {
    const chunkPath = path.join(parsed.dir, `${parsed.name}_part${i + 1}${parsed.ext}`);
    const content = chunks[i].map(row => serializeCsvRow(row)).join('\n');
    fs.writeFileSync(chunkPath, content, 'utf-8');
    writtenPaths.push(chunkPath);
  }

  return writtenPaths;
}

async function searchTmdbShow(title) {
  if (!TMDB_API_KEY) {
    return null;
  }

  try {
    const url = `${TMDB_BASE_URL}/search/tv?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(title)}`;
    const result = await makeHttpRequest(url);

    if (result.results && result.results.length > 0) {
      const show = result.results[0];
      return {
        id: show.id,
        title: show.name,
        posterPath: show.poster_path
      };
    }
    return null;
  } catch (error) {
    console.error(`  Error searching TMDB for "${title}": ${error.message}`);
    return null;
  }
}

async function searchTmdbMovie(title) {
  if (!TMDB_API_KEY) {
    return null;
  }

  try {
    const url = `${TMDB_BASE_URL}/search/movie?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(title)}`;
    const result = await makeHttpRequest(url);

    if (result.results && result.results.length > 0) {
      const movie = result.results[0];
      return {
        id: movie.id,
        title: movie.title,
        posterPath: movie.poster_path
      };
    }
    return null;
  } catch (error) {
    console.error(`  Error searching TMDB for "${title}": ${error.message}`);
    return null;
  }
}

async function getTmdbShowDetailsById(tmdbId) {
  if (!TMDB_API_KEY || !tmdbId) {
    return null;
  }

  try {
    const url = `${TMDB_BASE_URL}/tv/${tmdbId}?api_key=${TMDB_API_KEY}`;
    const show = await makeHttpRequest(url);
    return {
      id: show.id,
      title: show.name,
      posterPath: show.poster_path
    };
  } catch (error) {
    console.error(`  Error fetching TMDB TV details for id ${tmdbId}: ${error.message}`);
    return null;
  }
}

async function getTmdbMovieDetailsById(tmdbId) {
  if (!TMDB_API_KEY || !tmdbId) {
    return null;
  }

  try {
    const url = `${TMDB_BASE_URL}/movie/${tmdbId}?api_key=${TMDB_API_KEY}`;
    const movie = await makeHttpRequest(url);
    return {
      id: movie.id,
      title: movie.title,
      posterPath: movie.poster_path
    };
  } catch (error) {
    console.error(`  Error fetching TMDB movie details for id ${tmdbId}: ${error.message}`);
    return null;
  }
}

async function getTmdbSeasonDetails(tmdbShowId, seasonNumber) {
  if (!TMDB_API_KEY) {
    return null;
  }

  try {
    const url = `${TMDB_BASE_URL}/tv/${tmdbShowId}/season/${seasonNumber}?api_key=${TMDB_API_KEY}`;
    const result = await makeHttpRequest(url);
    return result;
  } catch (error) {
    console.error(`  Error fetching TMDB season ${seasonNumber} for show ${tmdbShowId}: ${error.message}`);
    return null;
  }
}

function updateSeasonInDb(seasonId, tmdbId) {
  return new Promise((resolve, reject) => {
    db.run(
      `UPDATE seasons SET tmdb_id = ? WHERE id = ?`,
      [tmdbId, seasonId],
      function(err) {
        if (err) return reject(err);
        resolve();
      }
    );
  });
}

function updateEpisodeInDb(episodeId, tmdbId) {
  return new Promise((resolve, reject) => {
    db.run(
      `UPDATE episodes SET tmdb_id = ? WHERE id = ?`,
      [tmdbId, episodeId],
      function(err) {
        if (err) return reject(err);
        resolve();
      }
    );
  });
}

async function convertShowsToYamtrack(showsData) {
  const tvRows = [headers];
  const seasonRows = [headers];
  const episodeRows = [headers];
  const errorRows = [headers];
  const planningRows = [headers];
  const seenTmdbIds = new Set();
  const showsById = {}; // Track shows by ID for season/episode processing
  const exportedTvShowIds = new Set();

  // First pass: process shows
  for (const show of showsData) {
    let mediaId = null;
    let image = '';
    let tmdbTitle = '';
    let isDuplicate = 0;
    let isNew = false;
    let dbShow = null;

    // ITERATION 7: Check database first by original_title
    dbShow = await getShowByOriginalTitle(show.title);
    
    if (dbShow) {
      console.log(`✓ Found in DB: ${show.title} (ID: ${dbShow.tmdb_id})`);
      mediaId = dbShow.tmdb_id;
      tmdbTitle = dbShow.tmdb_title;
      image = dbShow.poster_url;
      
      // ITERATION 8: If we have a TMDB ID, refresh missing metadata by ID (not by title)
      if (mediaId && (!tmdbTitle || !image) && TMDB_API_KEY) {
        console.log(`  Completing missing TMDB data by id for: ${show.title} (ID: ${mediaId})`);
        const tmdbShow = await getTmdbShowDetailsById(mediaId);
        
        if (tmdbShow) {
          if (!tmdbTitle) tmdbTitle = tmdbShow.title;
          if (!image && tmdbShow.posterPath) {
            image = TMDB_IMAGE_BASE_URL + tmdbShow.posterPath;
          }
          
          // Update database with completed data
          db.run(
            `UPDATE shows SET tmdb_title = ?, poster_url = ? WHERE id = ?`,
            [tmdbTitle, image, dbShow.id],
            (err) => {
              if (err) console.error(`Error updating show: ${err}`);
            }
          );
        } else {
          console.warn(`  TMDB details lookup by id failed for: ${show.title} (ID: ${mediaId})`);
        }
      }
    } else if (TMDB_API_KEY) {
      // ITERATION 7: Only search TMDB if not found in DB
      console.log(`  Not in DB, searching TMDB: ${show.title}`);
      let tmdbShow = await searchTmdbShow(show.title);

      if (!tmdbShow && hasYearSuffix(show.title)) {
        const titleWithoutYear = removeYearFromTitle(show.title);
        console.log(`  Retrying without year: "${titleWithoutYear}"`);
        tmdbShow = await searchTmdbShow(titleWithoutYear);
      }

      if (tmdbShow) {
        mediaId = tmdbShow.id;
        tmdbTitle = tmdbShow.title;
        if (tmdbShow.posterPath) {
          image = TMDB_IMAGE_BASE_URL + tmdbShow.posterPath;
        }
        console.log(`✓ Found on TMDB: ${show.title} (ID: ${mediaId})`);

        // Check if already seen in THIS run (true duplicate)
        if (seenTmdbIds.has(mediaId)) {
          console.log(`⚠️  Duplicate in current batch: ${show.title} (ID: ${mediaId})`);
          isDuplicate = 1;
        } else {
          seenTmdbIds.add(mediaId);
        }
      } else {
        console.log(`✗ Not found: ${show.title}`);
      }
    }

    let yamtrackStatus = statusMapping[show.status] || 'Planning';
    const jsonSeasons = Array.isArray(show.seasons) ? show.seasons : [];
    const allJsonEpisodes = jsonSeasons.flatMap(season => Array.isArray(season.episodes) ? season.episodes : []);
    const watchedJsonEpisodes = allJsonEpisodes.filter(episode => episode && episode.is_watched);

    if (allJsonEpisodes.length > 0 && watchedJsonEpisodes.length === allJsonEpisodes.length) {
      yamtrackStatus = 'Completed';
    }
    
    // Use getOrCreateShowInDb to handle both new and existing shows
    const result = await getOrCreateShowInDb(
      show.title,
      mediaId,
      tmdbTitle || null,
      image,
      yamtrackStatus,
      show.created_at,
      0 // not a movie
    );
    
    const showId = result.id;
    isNew = result.isNew;

    showsById[showId] = {
      title: show.title,
      mediaId: mediaId,
      image: image,
      status: show.status,
      yamtrackStatus: yamtrackStatus,
      isDuplicate: isDuplicate,
      createdAt: show.created_at,
      seasons: show.seasons || [],
      dbId: showId,
      isNew: isNew
    };

    const rowObj = {
      media_id: mediaId || '',
      source: 'tmdb',
      media_type: 'tv',
      title: show.title,
      image: image,
      season_number: '',
      episode_number: '',
      score: '',
      status: yamtrackStatus,
      notes: isDuplicate ? 'Duplicate' : (TMDB_API_KEY && !mediaId ? 'Not found on TMDB' : ''),
      start_date: show.created_at || '',
      end_date: '',
      progress: ''
    };

    if (isDuplicate || (!mediaId && TMDB_API_KEY)) {
      const reason = isDuplicate ? 'Duplicate TMDB ID in current batch' : 'No TMDB match found for show';
      pushErrorRow(errorRows, rowObj, reason);
    } else if (rowObj.status === 'Planning') {
      planningRows.push(headers.map(header => escapeCsvField(rowObj[header])));
    } else {
      tvRows.push(headers.map(header => escapeCsvField(rowObj[header])));
      exportedTvShowIds.add(String(showId));
    }
  }

  // Second pass: process seasons and episodes for non-duplicate, non-planning shows
  for (const [showId, showData] of Object.entries(showsById)) {
    if (showData.isDuplicate || showData.yamtrackStatus === 'Planning') {
      continue;
    }

    if (!showData.mediaId) {
      continue;
    }

    if (!exportedTvShowIds.has(String(showId))) {
      console.warn(`  Skipping seasons/episodes: TV parent row was not exported for "${showData.title}"`);
      continue;
    }

    let hasWatchedEpisodes = false;
    const seasonsToProcess = [];

    // ITERATION 7: Check database first for seasons/episodes
    const dbSeasons = await getSeasonsByShowId(parseInt(showId));
    
    if (dbSeasons.length > 0) {
      console.log(`  Using ${dbSeasons.length} season(s) from DB for: ${showData.title}`);
      for (const dbSeason of dbSeasons) {
        const dbEpisodes = await getEpisodesBySeasonId(dbSeason.id);
        const watchedDbEpisodes = dbEpisodes.filter(ep => ep.watched_at);
        
        if (watchedDbEpisodes.length > 0) {
          hasWatchedEpisodes = true;
          // Map DB episodes back to JSON format for compatibility
          seasonsToProcess.push({
            seasonNumber: dbSeason.season_number,
            seasonId: dbSeason.id,
            tmdbId: dbSeason.tmdb_id,
            episodes: watchedDbEpisodes.map(ep => ({
              number: ep.episode_number,
              id: { tmdb: ep.tmdb_id },
              is_watched: true,
              watched_at: ep.watched_at,
              status: ep.status
            })),
            allEpisodes: dbEpisodes.map(ep => ({
              number: ep.episode_number,
              id: { tmdb: ep.tmdb_id },
              is_watched: !!ep.watched_at,
              watched_at: ep.watched_at,
              status: ep.status
            }))
          });
        }
      }
    } else {
      // Filter seasons from JSON that have watched episodes
      for (const season of showData.seasons) {
        const watchedEpisodes = season.episodes.filter(ep => ep.is_watched);
        if (watchedEpisodes.length > 0) {
          hasWatchedEpisodes = true;
          seasonsToProcess.push({ 
            seasonNumber: season.number, 
            episodes: watchedEpisodes, 
            allEpisodes: season.episodes,
            seasonId: null,
            tmdbId: null
          });
        }
      }
    }

    // If no seasons or episodes, and show is "up_to_date", fetch all from TMDB
    if (!hasWatchedEpisodes && showData.status === 'up_to_date') {
      console.log(`  Fetching all seasons/episodes for "${showData.title}" (up_to_date with no episodes)`);
      
      // Fetch season 1 to get all episodes
      const tmdbSeasonDetails = await getTmdbSeasonDetails(showData.mediaId, 1);
      if (tmdbSeasonDetails && tmdbSeasonDetails.episodes) {
        // Create a fake "all watched" structure
        seasonsToProcess.push({ 
          seasonNumber: 1, 
          episodes: tmdbSeasonDetails.episodes.map(ep => ({ 
            ...ep, 
            is_watched: true, 
            watched_at: new Date().toISOString(),
            number: ep.episode_number,
            id: { tmdb: ep.id }
          })), 
          allEpisodes: tmdbSeasonDetails.episodes.map(ep => ({ 
            ...ep, 
            is_watched: true, 
            watched_at: new Date().toISOString(),
            number: ep.episode_number,
            id: { tmdb: ep.id }
          })),
          seasonId: null,
          tmdbId: null,
          forceCompleted: true
        });
      }
    }

    // Process watched seasons and episodes
    for (const { seasonNumber, episodes, allEpisodes, seasonId: existingSeasonId, forceCompleted } of seasonsToProcess) {
      let seasonDbId = existingSeasonId;
      let seasonDetails = null;

      if (TMDB_API_KEY) {
        seasonDetails = await getTmdbSeasonDetails(showData.mediaId, seasonNumber);
      }

      // Save or update season in DB (upsert behavior to prevent duplicates on rerun)
      const seasonUpsert = await getOrCreateSeasonInDb(
        parseInt(showId),
        seasonNumber,
        null,
        null,
        null,
        null
      );
      seasonDbId = seasonUpsert.id;

      // Collect episode dates for season start/end
      const watchedEpisodes = allEpisodes.filter(ep => ep.is_watched);
      let seasonStartDate = null;
      let seasonEndDate = null;
      let episodeCount = 0;

      if (watchedEpisodes.length > 0) {
        const sortedByWatch = watchedEpisodes.sort((a, b) => {
          const dateA = a.watched_at ? new Date(a.watched_at) : new Date(0);
          const dateB = b.watched_at ? new Date(b.watched_at) : new Date(0);
          return dateA - dateB;
        });
        seasonStartDate = sortedByWatch[0].watched_at;
        seasonEndDate = sortedByWatch[sortedByWatch.length - 1].watched_at;
        episodeCount = watchedEpisodes.length;
      }

      const jsonSeason = (showData.seasons || []).find(s => s.number === seasonNumber);
      const jsonSeasonEpisodes = (jsonSeason && Array.isArray(jsonSeason.episodes)) ? jsonSeason.episodes : [];
      const jsonSeasonWatchedEpisodes = jsonSeasonEpisodes.filter(ep => ep && ep.is_watched);

      let totalSeasonEpisodes = Array.isArray(allEpisodes) ? allEpisodes.length : 0;
      if (jsonSeasonEpisodes.length > 0) {
        totalSeasonEpisodes = jsonSeasonEpisodes.length;
      } else if (seasonDetails && Array.isArray(seasonDetails.episodes) && seasonDetails.episodes.length > totalSeasonEpisodes) {
        totalSeasonEpisodes = seasonDetails.episodes.length;
      }

      const allSeasonEpisodesWatched = jsonSeasonEpisodes.length > 0
        ? jsonSeasonWatchedEpisodes.length === jsonSeasonEpisodes.length
        : (totalSeasonEpisodes > 0 && watchedEpisodes.length >= totalSeasonEpisodes);
      const seasonYamtrackStatus = (showData.status === 'up_to_date' || forceCompleted || allSeasonEpisodesWatched) ? 'Completed'
        : (showData.yamtrackStatus === 'Dropped' ? 'Dropped'
          : (watchedEpisodes.length > 0 ? 'In progress' : 'Dropped'));

      // Insert season row (title is just show name, not "Season X")
      const seasonRow = {
        media_id: showData.mediaId || '',
        source: 'tmdb',
        media_type: 'season',
        title: showData.title, // Just the show title
        image: showData.image,
        season_number: seasonNumber,
        episode_number: '',
        score: '',
        status: seasonYamtrackStatus,
        notes: '',
        start_date: seasonStartDate || '',
        end_date: seasonEndDate || '',
        progress: episodeCount > 0 ? episodeCount : ''
      };

      if (
        showData.yamtrackStatus === 'Completed' ||
        showData.yamtrackStatus === 'In progress' ||
        showData.yamtrackStatus === 'Dropped'
      ) {
        seasonRows.push(headers.map(header => escapeCsvField(seasonRow[header])));
      } else {
        pushErrorRow(errorRows, seasonRow, `Season skipped because show status is "${showData.yamtrackStatus}"`);
      }

      // Insert episode rows for watched episodes
      for (const episode of allEpisodes) {
        if (episode.is_watched) {
          // Save or update episode in DB (upsert behavior to prevent duplicates on rerun)
          await getOrCreateEpisodeInDb(seasonDbId, episode.number, null, episode.watched_at, 'Completed');

          let episodeImage = '';
          if (!seasonDetails && TMDB_API_KEY) {
            // Fetch season details if we don't have them yet
            seasonDetails = await getTmdbSeasonDetails(showData.mediaId, seasonNumber);
          }
          
          if (seasonDetails && seasonDetails.episodes) {
            const matchedEpisode = seasonDetails.episodes.find(e => e.episode_number === episode.number);
            if (matchedEpisode && matchedEpisode.still_path) {
              episodeImage = TMDB_IMAGE_BASE_URL + matchedEpisode.still_path;
            }
          }

          const episodeRow = {
            media_id: showData.mediaId || '',
            source: 'tmdb',
            media_type: 'episode',
            title: showData.title, // Just the show title, not "Episode X"
            image: episodeImage,
            season_number: seasonNumber,
            episode_number: episode.number,
            score: '',
            status: 'Completed',
            notes: '',
            start_date: episode.watched_at || '',
            end_date: '',
            progress: ''
          };

          if (
            showData.yamtrackStatus === 'Completed' ||
            showData.yamtrackStatus === 'In progress' ||
            showData.yamtrackStatus === 'Dropped'
          ) {
            episodeRows.push(headers.map(header => escapeCsvField(episodeRow[header])));
          } else {
            pushErrorRow(errorRows, episodeRow, `Episode skipped because show status is "${showData.yamtrackStatus}"`);
          }
        }
      }
    }
  }

  return { tvRows, seasonRows, episodeRows, errorRows, planningRows };
}

async function convertMoviesToYamtrack(moviesData) {
  const rows = [headers];
  const errors = [headers];
  const seenTmdbIds = new Set();

  for (const movie of moviesData) {
    // Only process watched movies
    if (!movie.is_watched) {
      continue;
    }

    let mediaId = null;
    let image = '';
    let tmdbTitle = '';
    let isDuplicate = 0;
    let dbMovie = null;

    // ITERATION 7: Check database first by original_title
    dbMovie = await getMovieByOriginalTitle(movie.title);
    
    if (dbMovie) {
      console.log(`✓ Movie found in DB: ${movie.title} (ID: ${dbMovie.tmdb_id})`);
      mediaId = dbMovie.tmdb_id;
      tmdbTitle = dbMovie.tmdb_title;
      image = dbMovie.poster_url;
      
      // ITERATION 8: If we have a TMDB ID, refresh missing metadata by ID (not by title)
      if (mediaId && (!tmdbTitle || !image) && TMDB_API_KEY) {
        console.log(`  Completing missing TMDB data by id for movie: ${movie.title} (ID: ${mediaId})`);
        const tmdbMovie = await getTmdbMovieDetailsById(mediaId);
        
        if (tmdbMovie) {
          if (!tmdbTitle) tmdbTitle = tmdbMovie.title;
          if (!image && tmdbMovie.posterPath) {
            image = TMDB_IMAGE_BASE_URL + tmdbMovie.posterPath;
          }
          
          // Update database with completed data
          db.run(
            `UPDATE shows SET tmdb_title = ?, poster_url = ? WHERE id = ?`,
            [tmdbTitle, image, dbMovie.id],
            (err) => {
              if (err) console.error(`Error updating movie: ${err}`);
            }
          );
        } else {
          console.warn(`  TMDB movie details lookup by id failed for: ${movie.title} (ID: ${mediaId})`);
        }
      }
    } else if (TMDB_API_KEY) {
      // ITERATION 7: Only search TMDB if not found in DB
      console.log(`  Movie not in DB, searching TMDB: ${movie.title}`);
      let tmdbMovie = await searchTmdbMovie(movie.title);

      if (!tmdbMovie && hasYearSuffix(movie.title)) {
        const titleWithoutYear = removeYearFromTitle(movie.title);
        console.log(`  Retrying without year: "${titleWithoutYear}"`);
        tmdbMovie = await searchTmdbMovie(titleWithoutYear);
      }

      if (tmdbMovie) {
        mediaId = tmdbMovie.id;
        tmdbTitle = tmdbMovie.title;
        if (tmdbMovie.posterPath) {
          image = TMDB_IMAGE_BASE_URL + tmdbMovie.posterPath;
        }
        console.log(`✓ Movie found on TMDB: ${movie.title} (ID: ${mediaId})`);

        if (seenTmdbIds.has(mediaId)) {
          console.log(`⚠️  Movie duplicate in current batch: ${movie.title} (ID: ${mediaId})`);
          isDuplicate = 1;
        } else {
          seenTmdbIds.add(mediaId);
        }
      } else {
        console.log(`✗ Movie not found: ${movie.title}`);
      }
    }

    const movieDbResult = await getOrCreateShowInDb(
      movie.title,
      mediaId,
      tmdbTitle || null,
      image,
      'Completed',
      movie.watched_at || new Date().toISOString(),
      1 // is a movie
    );

    if (movieDbResult.isNew) {
      console.log(`  Movie DB: created row for "${movie.title}"`);
    } else {
      console.log(`  Movie DB: updated existing row for "${movie.title}" (ID: ${movieDbResult.id})`);
    }

    const rowObj = {
      media_id: mediaId || '',
      source: 'tmdb',
      media_type: 'movie',
      title: movie.title,
      image: image,
      season_number: '',
      episode_number: '',
      score: '',
      status: 'Completed',
      notes: isDuplicate ? 'Duplicate' : (TMDB_API_KEY && !mediaId ? 'Not found on TMDB' : ''),
      start_date: movie.watched_at || new Date().toISOString(),
      end_date: '',
      progress: ''
    };

    if (!mediaId || isDuplicate) {
      const reason = isDuplicate ? 'Duplicate TMDB ID in current batch' : 'No TMDB match found for movie';
      pushErrorRow(errors, rowObj, reason);
    } else {
      rows.push(headers.map(header => escapeCsvField(rowObj[header])));
    }
  }

  return { successRows: rows, errorRows: errors };
}

async function main() {
  try {
    if (!TMDB_API_KEY) {
      console.warn('⚠️  TMDB_API_KEY is empty - proceeding without TMDB lookup');
    }

    // Initialize database
    console.log('Initializing database...');
    await initializeDatabase();
    await cleanupMovieDuplicatesInDb();
    cleanupPreviousCsvOutputs();

    // Read shows JSON
    const showsInputPath = path.join(__dirname, 'shows.json');
    if (!fs.existsSync(showsInputPath)) {
      console.error(`Error: ${showsInputPath} not found`);
      process.exit(1);
    }

    const showsRawData = fs.readFileSync(showsInputPath, 'utf-8');
    const showsData = JSON.parse(showsRawData);

    if (!Array.isArray(showsData)) {
      console.error('Error: shows.json must contain an array of shows');
      process.exit(1);
    }

    console.log(`\nProcessing ${showsData.length} shows...`);
    const { tvRows, seasonRows, episodeRows, errorRows, planningRows } = await convertShowsToYamtrack(showsData);

    // Read movies JSON if exists
    let movieRows = [];
    let movieErrors = [];
    const moviesInputPath = path.join(__dirname, 'movies.json');
    if (fs.existsSync(moviesInputPath)) {
      const moviesRawData = fs.readFileSync(moviesInputPath, 'utf-8');
      const moviesData = JSON.parse(moviesRawData);
      
      if (Array.isArray(moviesData)) {
        console.log(`\nProcessing ${moviesData.length} movies...`);
        const movieResults = await convertMoviesToYamtrack(moviesData);
        movieRows = movieResults.successRows;
        movieErrors = movieResults.errorRows;
      }
    }

    // Combine rows in the correct order: tv, seasons, episodes, movies
    const allRows = [headers];
    allRows.push(...movieRows.slice(1)); // Skip headers
    allRows.push(...tvRows.slice(1)); // Skip headers
    allRows.push(...seasonRows.slice(1)); // Skip headers
    allRows.push(...episodeRows.slice(1)); // Skip headers

    // Combine errors
    const allErrors = [headers];
    allErrors.push(...errorRows.slice(1)); // Skip headers
    allErrors.push(...movieErrors.slice(1)); // Skip headers

    // Write success CSV (split every 2 Mo if needed)
    const outputPath = path.join(__dirname, 'yamtrack.csv');
    const outputFiles = writeCsvWithSplit(outputPath, allRows);
    console.log(`\n✓ Output: ${outputFiles.join(', ')}`);
    console.log(`✓ Successful: ${allRows.length - 1} items (tv + seasons + episodes + movies)`);
    console.log(`  - TV shows: ${tvRows.length - 1}`);
    console.log(`  - Seasons: ${seasonRows.length - 1}`);
    console.log(`  - Episodes: ${episodeRows.length - 1}`);
    console.log(`  - Movies: ${movieRows.length - 1}`);

    // Write planning CSV
    if (planningRows.length > 1) {
      const planningPath = path.join(__dirname, 'yamtrack_planning.csv');
      const planningFiles = writeCsvWithSplit(planningPath, planningRows);
      console.log(`✓ Planning: ${planningFiles.join(', ')} (${planningRows.length - 1} items)`);
    }

    // Write error CSV if there are errors
    if (allErrors.length > 1) {
      const errorPath = path.join(__dirname, 'yamtrack_error.csv');
      const errorFiles = writeCsvWithSplit(errorPath, allErrors);
      console.log(`✓ Errors: ${errorFiles.join(', ')} (${allErrors.length - 1} items)`);
    }

    // Database info
    console.log(`✓ Database: ${dbPath}`);
    console.log(`\n✓ Conversion complete!`);

    await closeDatabase();
  } catch (error) {
    console.error('Error:', error.message);
    if (db) await closeDatabase();
    process.exit(1);
  }
}

main();
