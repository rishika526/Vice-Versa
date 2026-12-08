/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        teal: {
          50: '#EFFCFB',
          100: '#CCF7F3',
          200: '#99EEE7',
          300: '#5CDCD3',
          400: '#26C2B8',
          500: '#0D9488',
          600: '#0B6E75',
          700: '#0B5A61',
          800: '#10494F',
          900: '#123D42',
          950: '#042529',
        },
        slate: {
          850: '#172030',
          950: '#080D16',
        }
      },
      fontFamily: {
        sans: ['Inter', 'system-ui', '-apple-system', 'sans-serif'],
        display: ['"Plus Jakarta Sans"', 'Inter', 'system-ui', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'monospace'],
      }
    },
  },
  plugins: [],
}

