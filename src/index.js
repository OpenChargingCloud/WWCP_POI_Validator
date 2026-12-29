/*
 * One script for the page and for its worker: the library is loaded once. Each takes its own part of it, the page never the
 * worker and the worker never the page, whose map needs a window.
 */

if (typeof document === 'undefined')
    import(/* webpackMode: "eager" */ './worker.js');
else
    import(/* webpackMode: "eager" */ './main.js');
