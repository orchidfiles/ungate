/** The server is shutting down and its drain window ran out while this stream was still open. */
export class ServerDraining extends Error {
	constructor() {
		super('server shutting down');
		this.name = 'ServerDraining';
	}
}

type Cutter = (cut: ServerDraining) => void;

const cutters = new Set<Cutter>();

/** Tapped streams now open, so a stopping server can end them with their provider's terminal event. */
export class OpenStreams {
	static add(cutter: Cutter): void {
		cutters.add(cutter);
	}

	static remove(cutter: Cutter): void {
		cutters.delete(cutter);
	}

	static count(): number {
		return cutters.size;
	}

	/** Ends every open tapped stream; returns how many there were. */
	static cutAll(): number {
		const open = [...cutters];
		const cut = new ServerDraining();

		for (const cutter of open) {
			cutter(cut);
		}

		return open.length;
	}
}
