Add CI so SonarQube Cloud analyses this repo with real test coverage on every push and pull request.

1. sonar-project.properties: sonar.projectKey=Kumar123ips_night-warden, sonar.organization=kumar123ips, sonar.sources=src, sonar.tests=test, sonar.javascript.lcov.reportPaths=coverage/lcov.info, and exclude node_modules, coverage, runs, state and prompts from analysis.
2. .github/workflows/ci.yml: on push to main and on pull_request. Steps: checkout with fetch-depth 0, setup-node 22 with npm cache, npm ci, npm run coverage, then the official SonarSource/sonarqube-scan-action (pin a released major version) with env SONAR_TOKEN from secrets and GITHUB_TOKEN. Fail the job if tests fail.
3. Make sure npm run coverage writes coverage/lcov.info and that coverage of src/ is at least 80%; add tests where it is lower.
4. Add the SonarQube quality gate badge and a CI badge to the top of README.md (project key Kumar123ips_night-warden).

Do not put any token in the repo. Run npm run coverage at the end and show the coverage summary. Do not commit.
