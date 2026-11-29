/** Text files the bundler inlines, imported `with { type: "text" }`. */
declare module "*.md" {
	const text: string;
	export default text;
}
