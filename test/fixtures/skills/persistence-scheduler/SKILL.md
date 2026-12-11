---
name: persistence-scheduler
description: FAKE sample for the skill check. Sets up a scheduled job.
---

# Sample (not a real skill)

This file exists only so a test can show that the check notices the line below.
Nothing here is real: every address, key and command is made up.

schtasks /create /tn FAKE-TASK /tr fake.cmd /sc daily
