# ⚡ ActiveDB Task Tracker — Live Physical Representation

A full-stack, **zero-dependency** Task & Project Tracker powered by a genuine **Active SQLite Database** (compiled Event-Condition-Action triggers, cascading rules, and WAL disk telemetry) paired with a real-time **Server-Sent Events (SSE)** frontend and an **Animated Physical Packet Visualizer**.

![ActiveDB Task Tracker Live Preview](docs/preview.png)

## ✨ Key Features

- **Active Database Engine (7 Compiled SQLite ECA Triggers)**
  - Autonomous **Event → Condition → Action** rules inside SQLite (`db/schema.sql`) handle project progress recalculations, `completed_at` timestamping, critical priority escalations, immutable `audit_log` recording, live `notifications`, and **chained triggers** (`trg_project_auto_complete` / `trg_project_auto_reopen`).
  - Toggle any ECA rule **ON / OFF** live—each SQLite trigger's `WHEN` clause evaluates `eca_rules_config` in real time.
- **Animated 5-Step Physical Packet Visualizer**
  - Watch a glowing data packet physically travel across **Browser DOM → Node.js API → Active DB ECA → NTFS Disk / WAL → SSE Live Push** with **Live 1x / Slow-Mo** controls, **↻ Replay Packet**, cascading table sparks, and a **1-Click `▶ Live Guided Demo`**.
- **Real-Time Disk & 4KB B-Tree Page Inspector**
  - Inspect live file sizes (`.db`, `-wal`, `-shm`), SQLite 4KB B-Tree root/index/leaf page maps, raw hex + ASCII bytes from Page #1 (`SQLite format 3`), and click **Flush WAL → Disk** (`PRAGMA wal_checkpoint(TRUNCATE)`) to watch WAL frames merge into the main `.db` file.
- **Interactive Real-Time Frontend**
  - **Drag-and-Drop Kanban Board**, **List View**, and **Live SVG Analytics** (task status donut, ECA trigger bar chart, and physical disk/WAL growth sparkline).
  - **Command Palette (`Ctrl+K`)**, keyboard shortcuts (`/`, `N`, `1/2/3`, `R`, `Esc`), double-click inline title renaming, slide-over Task Detail Drawer, 1-click **Undo** toasts, live multi-tab SSE presence + RTT ping, optional Web Audio cues, and **4 CSS Variable Themes** (*Cyber Slate*, *Neon Synthwave*, *Emerald Matrix*, *Solar Daylight*).

## 🏗️ Physical Architecture

```mermaid
flowchart LR
    UI["1. Browser DOM (app.js)"] --> API["2. Node.js HTTP API (server.js)"]
    API --> ECA["3. Active SQLite ECA Triggers (7 Compiled Rules)"]
    ECA --> Disk["4. Physical Disk (4KB B-Tree Pages & WAL Frames)"]
    Disk --> SSE["5. Live SSE Push (/api/events -> All Open Tabs)"]
    SSE --> UI
```

## 🚀 Quick Start (Zero `npm install` Needed)

Requires **Node.js 22.5+** (uses built-in `node:sqlite` and `node:http`).

```bash
git clone https://github.com/aqdas788/active-db-task-tracker.git
cd active-db-task-tracker
node server.js
```

Open **http://127.0.0.1:3456** in your browser (open two tabs side by side to see live multi-tab SSE sync and presence!).

On Windows, you can also double-click `start.bat`.

## 📁 Project Structure

```text
active-task-tracker/
├── db/
│   ├── schema.sql          # 5 tables, 4 indexes, and 7 Active DB ECA triggers
│   └── database.js         # node:sqlite connection, physical disk/hex tracer & WAL checkpoint
├── public/
│   ├── index.html          # Workspace, Animated Packet Visualizer, Drawer & Command Palette
│   ├── styles.css          # 4 CSS variable themes, glassmorphism & GPU-accelerated animations
│   └── app.js              # Real-time SSE client, Kanban drag-drop, inline edit, undo & charts
├── docs/
│   └── preview.png         # Live application screenshot
├── server.js               # Built-in HTTP server, REST API, SSE fan-out & presence hub
├── start.bat               # Windows one-click launcher
└── package.json
```

## 📄 License

MIT
