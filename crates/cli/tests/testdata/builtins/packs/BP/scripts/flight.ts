export interface Flight {
	height: number;
}

export const climb = (flight: Flight, by: number): Flight => ({ height: flight.height + by });
