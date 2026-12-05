import firebaseSecurityRules from "@firebase/eslint-plugin-security-rules";

export default [
  {
    files: ["**/*.rules"],
    ...firebaseSecurityRules.configs["flat/recommended"]
  }
];
