// import_demo.sps — lexical cross-module macro import example
import meta { square } from "./math_macros.sps";

const out = square 5;
console.log("square=" + out);
