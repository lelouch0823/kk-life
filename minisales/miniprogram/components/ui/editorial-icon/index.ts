Component({
  options: {
    styleIsolation: 'isolated',
  },
  properties: {
    name: {
      type: String,
      value: 'info',
    },
    size: {
      type: String,
      value: 'md', // xs | sm | md | lg | xl
    },
    tone: {
      type: String,
      value: 'inherit', // inherit | primary | secondary | muted | inverse | gold | success | warning | danger | info
    },
  },
});
