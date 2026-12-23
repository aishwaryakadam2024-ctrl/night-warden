Bug found during the pull-the-plug demo on the morgan fork: every fix used the same branch name.

src/agents/fixer.js branchName(issue) keeps only the first 12 characters of the SonarQube issue key. SonarQube keys of one project often share a long prefix (all morgan keys start with "AaKZCNPB1XJZqrjEDi5"), so every issue got the branch "night-warden/AaKZCNPB1XJZ". It only worked because one PR was open at a time and each branch was deleted after merge.

Fix it:
- branchName(issue) must give different issues different branch names, stay short and readable, and be stable (the same issue always gets the same name, so a resumed issue finds its branch again).
  Use the "night-warden/" prefix, then the last 8 characters of the key (letters, digits, - and _ only), then "-" and the first 6 hex characters of a SHA-1 of the full key. Example shape: night-warden/qrjEDi5a-1f3c9b.
- Keep the old behaviour for issues already in the progress store: if an issue record already has a `branch` saved, keep using that saved branch when resuming. Only new issues get the new name.
- Add tests: two keys with a shared 19-character prefix give different names; the same key always gives the same name; the name matches ^night-warden/[A-Za-z0-9_-]{1,8}-[0-9a-f]{6}$; a resumed issue with a saved branch keeps it.

Change nothing else. Run npm test at the end and make sure it passes. Do not commit.
