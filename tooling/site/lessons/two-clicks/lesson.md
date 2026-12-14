# Two clicks, one light

The keeper presses the switch twice, one second apart. Does the second click buy the boat another second of light?

## Action

Predict when it will go dark, then try two clicks.

## Explanation

The first click starts a Run. While it waits, the second click starts another. Both control the same beam. Watch the Run numbers in the inspector.

## What happened?

With the original code the first Run hides the light at two seconds. The second hides it again at three. Change the wait and try another prediction.

## For programmers

The default policy allows another Run during a wait. NorthTalk also has queued, dropping and replacing policies.
