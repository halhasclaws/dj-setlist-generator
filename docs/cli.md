# Command-line tool

Settings, output, confidence levels and helper scripts for running the setlist generator on your own computer. Installing it and the basic commands are in the [README](../README.md).

## Settings

Settings go in `.env`. The tables show the default in the code, used when a line is missing.

`.env.example` differs from those defaults in five places: `AUTO_CREATE_SPOTIFY_PLAYLIST=true`, `MAX_BACKOFF_DELAY=60`, `BATCH_SIZE=20`, `CLEANUP_CHECKPOINTS=false` and a placeholder `NTFY_TOPIC`. It also lists `CHECKPOINT_INTERVAL`, `MIN_CONFIDENCE_THRESHOLD` and `BACKOFF_DELAY`, which nothing uses.

### Links, playlists and output

| Setting | Default | What it does |
|---|---|---|
| `ENABLE_SPOTIFY` | true | Add Spotify links (needs API keys) |
| `ENABLE_YOUTUBE` | true | Add YouTube links (no key needed) |
| `ENABLE_DISCOGS` | false | Add Discogs links (needs a token or OAuth app) |
| `ENABLE_SPOTIFY_PLAYLISTS` | true | Create Spotify playlists. It asks before making a set's playlist, but with a DJ name or `--artist` it finds or creates a private artist playlist without asking |
| `AUTO_CREATE_SPOTIFY_PLAYLIST` | false | Create each set's playlist without asking |
| `CREATE_SET_PLAYLISTS` | true | One playlist per set; when false, only the artist playlist is filled |
| `ENABLE_HTML_OUTPUT` | true | Write the interactive HTML page |
| `ARTIST_IMAGE_MIN_GENRE_OVERLAP` | 0.2 | How much genres must overlap (0 to 1) to accept an artist photo |
| `NTFY_TOPIC` | empty | Send push notifications to this ntfy.sh topic |

### Finding an artist's sets

| Setting | Default | What it does |
|---|---|---|
| `DISCOVERY_RESULTS_PER_QUERY` | 20 | Results fetched per search |
| `MIN_SET_DURATION_MINUTES` | 20 | Shortest recording that counts as a set |
| `MAX_SETS_PER_ARTIST` | 0 | Most sets to process (0 = no limit) |
| `DISCOVERY_AI_REVIEW` | auto | Hosted app: `auto` reviews admin submissions, `off` never does. The command line never reviews; there, `off` only stops the deeper searches below |
| `DISCOVERY_DEEP_SOUNDCLOUD` | auto | Deeper SoundCloud searches. `auto` runs them only with the AI review in the hosted app, and whenever `claude` is installed on the command line |
| `DISCOVERY_PROFILE_MODEL` | sonnet | Writes the artist profile that candidates are judged against (hosted app only, like the next two) |
| `DISCOVERY_REVIEW_MODEL` | haiku | Judges every candidate |
| `DISCOVERY_ESCALATE_MODEL` | opus | Second look at unsure candidates (`off` = none) |

### Recognition

| Setting | Default | What it does |
|---|---|---|
| `SEGMENT_DURATION` | 30 | Seconds per segment |
| `SEGMENT_OVERLAP` | 15 | Seconds of overlap, to catch transitions |
| `CONCURRENT_RECOGNITIONS` | 2 | Shazam requests at once |
| `BATCH_SIZE` | 10 | Segments per checkpoint |
| `RECOGNITION_TIMEOUT` | 15 | Seconds before a request times out |
| `BASE_DELAY` | 0.3 | Random delay between requests, from 0 to this many seconds |
| `MAX_RETRIES` | 5 | Tries before giving up after a timeout, connection error or server error |
| `MAX_BACKOFF_DELAY` | 30 | Longest base wait between those tries, in seconds |
| `JITTER_INTERVAL_SIZE` | 4.0 | Random extra wait between those tries, from 0 to this value squared, in seconds |
| `QUOTA_COOLDOWN_DURATION` | 60 | Shortest pause for all requests after Shazam throttles one, in seconds. Also the pause after a YouTube bot check |

When Shazam throttles a request (HTTP 429), the tool waits 60 s, then doubles the wait. It allows each segment 5 minutes and stops when the next wait would go past that, usually after about 3 minutes. That set then stops with an error, with its finished segments saved. Run the same command again to continue.

### Checkpoints and cleanup

| Setting | Default | What it does |
|---|---|---|
| `ENABLE_CHECKPOINTS` | true | Save progress so an interrupted run can resume |
| `CLEANUP_TEMP_FILES` | true | Delete the downloaded audio when done |
| `CLEANUP_CHECKPOINTS` | true | Delete checkpoints when done |

### Building the setlist

| Setting | Default | What it does |
|---|---|---|
| `MIN_CLUSTER_SIZE` | 3 | Fewest detections that count as a track |
| `MIN_CLUSTER_DENSITY` | 0.25 | Fewest detections per segment across the track's span |
| `MIN_UNKNOWN_GAP_SIZE` | 6 | Segments in a gap before it is listed as Unknown Track |
| `OVERLAP_RESOLUTION_ENABLED` | true | Keep only the stronger of two overlapping tracks |
| `OVERLAP_THRESHOLD` | 0.3 | Overlap at which two tracks compete |

`CLUSTERING_PROFILE=offset_agreement` switches to the rules the hosted app uses. They and their settings are explained in `config.py`.

**False positives.** Add tracks that Shazam wrongly reports to `false_positive_rules.json`. A rule matches on `shazam_track_id`, or else on artist and title. Matches are removed when the setlist is built; checkpoints keep the raw Shazam results.

**Link matching.** A link is kept only when there is evidence it is the same track (`spotify_matching.py`, `platform_matching.py`). New output records this as `link_matching_version: 2` and `platform_matches`, and set pages prefer a confirmed Spotify link, then a confirmed YouTube one. A missing link means that no match was confirmed, not that the track isn't on that service. If a set explicitly rejects a link, the track's older stored link isn't used in its place. Genre overlap alone never confirms a match.

Links stored before version 2 are never rechecked: not by a deploy, by regenerating HTML or by `backfill_enrichment.py`. Fixing a wrong link in Production needs a separately reviewed re-enrichment of that track, including its Spotify artwork and audio features and an archive cache refresh.

## Output

Each set gets three files:

- **JSON:** all track data and metadata.
- **Markdown:** a readable setlist with timestamps and links.
- **HTML:** an interactive page that opens in any browser. It has the YouTube or SoundCloud player, a clickable timeline, track cards that jump to their place in the mix, search, sorting (timeline, BPM, artist, confidence), genre and label filters, a compact view and a floating playback control.

A track in the Markdown file looks like this:

    # DJ Set Name

    **By:** DJ Name
    **Duration:** 1:30:00

    ## Tracklist

    ### 1. Artist - Track Name 🟢
    **Time:** 0:00 – 6:30
    **Confidence:** HIGH (15 detections, 75% density)
    **Links:** [Spotify](https://...) • [YouTube](https://...) • [Discogs](https://...)

### Confidence levels

Confidence depends on how often a track was detected and how densely (detections divided by the segments they span).

| Level | Detections |
|---|---|
| 🟢 HIGH | 10 or more, or 8 or more at 70% density |
| 🟡 MEDIUM | 5 or more at 60% density, or 3 or more at 75% density |
| 🟠 LOW | Fewer or sparser than that |
| ⚪ UNCERTAIN | A gap where nothing was recognized |

### Where files go

`<artist>/` is there only when you gave a DJ name or used `--artist`; a plain link goes straight to `<mix>/`.

| Folder | Holds |
|---|---|
| `assets/<artist>/<mix>/` | Downloaded audio. Segments are deleted after each batch |
| `checkpoints/<artist>/<mix>/` | Progress, for resuming |
| `checkpoints/<artist>/discovery.json` | Saved search results (DJ name only), deleted after processing when `CLEANUP_CHECKPOINTS=true`. While the file exists, running the same name again reuses it and finds no new sets, so delete it to search again |
| `output/<artist>/<mix>/` | The set's JSON, Markdown and HTML |
| `output/<artist>/artist_summary.*` | Summary across the artist's sets, as `.md`, `.json` and `.html` |
| `output/index.html` | Overview of all artists, updated after each artist run |

## Helper scripts

**`backfill_html.py`** rebuilds HTML pages from existing JSON, for example after the page design changes.

```bash
python backfill_html.py                 # everything
python backfill_html.py "Jay Tripwire"  # one artist
python backfill_html.py --dry-run       # show what would change
```

**`backfill_enrichment.py`** fills in metadata from Spotify, ReccoBeats and Discogs, for example after you add an API key. It uses the links already stored and never rematches them.

```bash
python backfill_enrichment.py                             # everything
python backfill_enrichment.py "Jay Tripwire"              # one artist
python backfill_enrichment.py --dry-run                   # show what would change
python backfill_enrichment.py --set-artist-profiles-only  # only each set's artist profile
```

**`master_summary.py`** rebuilds `output/index.html`. It runs by itself after each artist run.
