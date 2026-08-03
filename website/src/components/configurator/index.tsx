// The stylesheet is imported here rather than in Configurator.tsx so that the
// generator inside it stays importable from plain Node: scripts/smoke-templates.mts
// runs the same TEMPLATES and generateCode under tsx, which has no idea what
// to do with a CSS import.
import "../../css/configurator.css";

export { ConfiguratorPage as default } from "./Configurator";
