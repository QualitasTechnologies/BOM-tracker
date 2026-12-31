# Engineering costs come from Pulse

`getProjectCosts` asks Pulse (`POST /api/project-costing`) for the cost of time on each linked project. Pulse works it out from the pay in People & Pay, month by month, and the time people logged. Only the result is sent, without anybody's pay. This function adds the overheads at the end; the percentage is set in Pulse, under People & Pay.

Nothing is stored here, so a corrected salary shows in past months the next time the page opens. The `engineerRates` records are not read any more and are left as they are.

## Setting it up, in this order

1. Make a long random key, such as `openssl rand -hex 32`.
2. Put it on the Pulse server as `PROJECT_COSTS_KEY`, and restart Pulse. Pulse refuses the request without it, or when it is shorter than 32 characters.
3. Give this project the same key: `firebase functions:secrets:set PROJECT_COSTS_KEY`.
4. Deploy the function: `firebase deploy --only functions:getProjectCosts`.

Pulse has to be live with `/api/project-costing` before step 4. Until step 4 the old function keeps working with its own rates. If Pulse cannot answer, the cost pages say so and show no figures.
