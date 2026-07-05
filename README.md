# TvTime2Yamtrack

## Description

**TvTime2Yamtrack** is a vibe-coded converter that migrates your TV series viewing history from the **TV Time** app to **Yamtrack**.

The application exports your viewing data from [TV Time Liberator](https://github.com/Hobo-Ware/tv-time-liberator) (JSON export) and enriches it with metadata from **TMDB** (The Movie Database), then generates CSV files ready to import into [Yamtrack](https://fuzzygrim.github.io/Yamtrack/release/media-imports/?h=csv#yamtrack-csv-format).

### Features

- ✅ Convert TV series from TV Time to Yamtrack format
- ✅ Automatic data enrichment via TMDB API (posters, official IDs, etc.)
- ✅ Season and episode management with status tracking
- ✅ Automatic matching between TVDB (TV Time source) and TMDB data
- ✅ Export to optimized CSV file sizes
- ✅ Approximate handling of dropped/abandoned shows
- 📊 SQLite database for tracking and debugging

**Goal:** Automate 90% of the migration work—let the tool do the heavy lifting, so you only need to handle edge cases manually.

---

## ⚠️ Disclaimer

**This is a one-shot personal project provided as-is. It was created due to TV Time shutting down in mid-July 2026.**

- ❌ **NO SUPPORT AVAILABLE**
- ❌ No guarantee of functionality
- ❌ Bug fixes and improvements are your responsibility
- ✅ Feel free to modify and adapt the code for your needs

---

## Setup

### TMDB API Key

Before using the application, you must add your TMDB API key to the `converter.js` file:

```javascript
const TMDB_API_KEY = 'YOUR_TMDB_API_KEY_HERE'; // Line 9 of converter.js
```

**To get a TMDB API key:**
1. Go to https://www.themoviedb.org/settings/api
2. Create an account if needed
3. Request an API key (free)
4. Copy your key and replace it in the code

---

## Limitations & Notes

### ⚠️ Data Alignment

Depending on matching errors encountered during execution, **you may need to modify the TV Time Liberator JSON export manually** to properly align data between TVDB (TV Time source) and TMDB (this application's source).

**Examples:**
- "The Haunting of Hill House" and "The Haunting of Bly Manor" are two distinct shows on TMDB, but TV Time merged them under "The Haunting" (as seasons 1 and 2).
- Some shows don't exist in TMDB (e.g., YouTube videos) and must be manually removed from the JSON export.

### 🔧 Manual ID Correction

If the application detects incorrect matching between a TV Time series and its equivalent TMDB series, **you will need to manually correct the IDs in the SQLite database** (`shows.db`).

To fix a match:
1. Modify the `shows` table, field `tmdb_id` with the correct TMDB ID
2. Clear `tmdb_title` and `poster_url` fields
3. Optionally purge the `episodes` and `seasons` tables for that show

**Example:** The "Scream" movie from 1996 vs. the 2022 reboot may be confused by the matcher.

### 📺 Show Status Handling

The application handles shows you started but abandoned during viewing with **approximate accuracy**. "Dropped" statuses are mapped from TV Time's "stopped" statuses.

If a show is marked as "up to date" but has no episodes, the show and all its seasons/episodes will be marked as "Completed".

### After Import

**Note:** Some seasons/episodes may not be correctly marked during the conversion. You may need to manually adjust their status in Yamtrack.

---

## Installation & Usage

### Requirements
- Node.js (v14 or higher)
- TV Time Liberator JSON export (⚠️ get it before TV Time shuts down!)

### Installation

```bash
npm install
```

### Usage

Place `shows.json` and `movies.json` (from TV Time Liberator) in the project folder.

```bash
node converter.js
```

The application will:
1. Read your TV Time data
2. Fetch TMDB metadata for each series
3. Generate CSV files for Yamtrack
4. Create a `shows.db` database for tracking

---

## Generated Files

- `shows.db` : SQLite database containing history and matching data
- `export-*.csv` : CSV files ready to import into Yamtrack (split if needed to stay under 2 MB)

---

## Troubleshooting

If you encounter issues:

1. **Verify your TMDB API key** in `converter.js`
2. **Check the database** `shows.db` to identify problematic matches
3. **Modify the TV Time Liberator JSON** if matches are incorrect
4. **Manually fix IDs** in the database if detection fails

---

Happy migrating! 🎬

---

## Screenshots

### Dropped Shows

| TV Time | Yamtrack |
|---------|----------|
| ![Dropped Shows - TV Time](./img/dropped_tvtime.png) | ![Dropped Shows - Yamtrack](./img/dropped_yamtrack.png) |

### Completed Shows

| TV Time | Yamtrack |
|---------|----------|
| ![Completed Shows - TV Time](./img/completed_tvtime.png) | ![Completed Shows - Yamtrack](./img/completed_yamtrack.png) |



