# Majlis OS

**AI-Powered Digital Marketing Agency OS — Bilingual EN / AR (RTL)**

Majlis OS is the operating workspace for a digital marketing agency run by a coordinated team of specialized AI agents. The agency owner retains final authority over consequential actions.

## Agency Team
- Chief of Staff
- Researcher
- Strategist
- Copywriter
- Designer
- Media Buyer
- Sales
- Support

## Current Capabilities
- Bilingual English / Arabic workspace with RTL support
- Marketing-agency request intake and specialist assignment
- Persistent local SQLite storage for requests
- Realtime workspace events over WebSocket
- Human approval gate for consequential action requests

The current team directory and intake workflow do not by themselves mean that eight independent autonomous agents or a complete agent-to-agent runtime are already implemented.

## Data Compatibility
Historical security-review records are retained in the existing SQLite database and displayed as archived records. New security-council requests are no longer accepted or exposed by the application API. No existing database rows are deleted by this change.

## Quick Start
```bash
npm install
npm run dev
```
Open http://127.0.0.1:4181

## License
MIT
