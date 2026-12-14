const signal = `on click {button: 0}
  show beam
  wait 2 s
  hide beam
end click`;

export const lessons = [
  {
    id: 'first-light',
    number: 1,
    title: 'Turn on the light',
    intro:
      'Dusk is falling over Northhaven. A fishing boat is heading home and the keeper needs a hand.',
    action: 'Click the lighthouse to light the way.',
    explanation:
      'Your click sends a message called `click` to the lighthouse. The lines between `on click` and `end click` are its instructions for answering that message. Together they form a Handler.',
    tryIt:
      'Press Run to start from darkness and send a click. Try changing `show` to `hide`. What happens on the next Run?',
    note: 'The pattern {button: 0} matches a primary click. A tap or keyboard activation here sends that same message.',
    source: `on click {button: 0}
  show beam
end click`,
  },
  {
    id: 'colour',
    number: 2,
    title: 'Make it your own',
    intro:
      'The keeper wants a signal that stands out against the sunset. Give the light a colour of your own.',
    action: 'Pick a colour, then watch the beam.',
    explanation:
      'The light is an object named `beam`. Its colour is a property called `fill`. The word `set` changes a property. Look for the new colour inside the quotation marks.',
    tryIt:
      'Try a green signal. Can you make it shine white by replacing the colour with `"#ffffff"` and pressing Run?',
    note: 'The six digits after # describe red, green and blue in pairs. The quotes turn the colour code into a text value.',
    source: `on click {button: 0}
  set the fill of beam to "#ffcf68"
  show beam
end click`,
  },
  {
    id: 'flash',
    number: 3,
    title: 'Make it flash',
    intro:
      'Sailors recognise a lighthouse by its rhythm. A steady light could be a window on shore. Give this one a short, unmistakable flash.',
    action: 'Click the tower. Watch where the code pauses.',
    explanation:
      'The Handler shows the beam, waits for two seconds, then hides it. Each time the Handler starts, NorthTalk makes a Run. A waiting Run remembers where to continue.',
    tryIt:
      'Make the light shine for exactly three seconds after one click, then go dark. Check your answer whenever you like.',
    note: 'The clock belongs to the application running the Script. A wait lets other Runs start while this one is suspended.',
    source: signal,
  },
  {
    id: 'two-clicks',
    number: 6,
    title: 'Two clicks, one light',
    intro:
      'The keeper presses the switch twice, one second apart. Does the second click buy the boat another second of light?',
    action: 'Predict when it will go dark, then try two clicks.',
    explanation:
      'The first click starts a Run. While it waits, the second click starts another. Both control the same beam. Watch the Run numbers in the inspector.',
    tryIt:
      'With the original code the first Run hides the light at two seconds. The second hides it again at three. Change the wait and try another prediction.',
    note: 'The default policy allows another Run during a wait. NorthTalk also has queued, dropping and replacing policies.',
    source: signal,
  },
];
